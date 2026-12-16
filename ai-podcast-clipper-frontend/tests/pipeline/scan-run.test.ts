import test from "node:test";
import assert from "node:assert/strict";

import {
  applyRunState,
  buildScanRequest,
  DEFAULT_MAX_POLLS,
  DEFAULT_POLL_INTERVAL,
  MAX_CONSECUTIVE_POLL_ERRORS,
  runScanWorkflow,
  stageForHandle,
  statusesUpTo,
  STEP_BUDGET_MS,
} from "../../src/lib/pipeline/scan-run.ts";
import type {
  DispatchGate,
  StepRunner,
  ScanWorkflowReport,
} from "../../src/lib/pipeline/scan-run.ts";
import { GatewayRejectedError } from "../../src/server/gateway.ts";
import type { WorkerGateway } from "../../src/server/gateway.ts";
import type { ChunkRecord } from "../../src/lib/pipeline/chunk-state.ts";
import type {
  Health,
  ProbeRequest,
  RenderRequest,
  RunHandle,
  ScanChunkRequest,
  SourceMeta,
} from "../../src/lib/contracts.ts";
import { MemoryChunkStore } from "../support/memory-chunk-store.ts";
import type { MemorySeed } from "../support/memory-chunk-store.ts";

const NOW = 1_700_000_000_000;
const now = () => NOW;

/* ------------------------------------------------------------------ helpers */

class RecordingSteps implements StepRunner {
  readonly runs: string[] = [];
  readonly sleeps: Array<{ id: string; duration: string }> = [];

  async run<T>(id: string, fn: () => Promise<T>): Promise<T> {
    this.runs.push(id);
    return fn();
  }

  async sleep(id: string, duration: string): Promise<void> {
    this.sleeps.push({ id, duration });
  }
}

interface Script {
  dispatch?: (request: ScanChunkRequest, key: string) => RunHandle | Error;
  polls?: Array<RunHandle | Error>;
  /** Results for successive getRunByChunk calls; the last one repeats. */
  lookups?: Array<RunHandle | null | Error>;
}

class ScriptedGateway implements WorkerGateway {
  readonly dispatchCount = { value: 0 };
  readonly keys: string[] = [];
  readonly requests: ScanChunkRequest[] = [];
  readonly cancelled: string[] = [];
  readonly lookupCount = { value: 0 };
  readonly healthCount = { value: 0 };
  private readonly script: Script;
  private pollIndex = 0;

  constructor(script: Script = {}) {
    this.script = script;
  }

  async probe(_request: ProbeRequest): Promise<SourceMeta> {
    throw new Error("probe is not part of the scan workflow");
  }

  async scanChunk(
    request: ScanChunkRequest,
    key: string,
  ): Promise<RunHandle> {
    this.dispatchCount.value += 1;
    this.keys.push(key);
    this.requests.push(request);

    const value = this.script.dispatch?.(request, key);
    if (value instanceof Error) throw value;
    return (
      value ?? {
        runId: "run-1",
        state: "running",
        progress: 0,
        stage: "transcribing",
      }
    );
  }

  async getRun(runId: string): Promise<RunHandle> {
    const list = this.script.polls ?? [];
    const index = Math.min(this.pollIndex, list.length - 1);
    this.pollIndex += 1;

    const value = list[index];
    if (value === undefined) {
      return { runId, state: "running", progress: 0.5, stage: "analysing" };
    }
    if (value instanceof Error) throw value;
    return value;
  }

  async getRunByChunk(_chunkId: string): Promise<RunHandle | null> {
    const list = this.script.lookups ?? [];
    const index = Math.min(this.lookupCount.value, list.length - 1);
    this.lookupCount.value += 1;

    const value = list[index];
    if (value === undefined) return null;
    if (value instanceof Error) throw value;
    return value;
  }

  async cancelRun(runId: string): Promise<void> {
    this.cancelled.push(runId);
  }

  async render(_request: RenderRequest, _key: string): Promise<RunHandle> {
    throw new Error("render is not part of the scan workflow");
  }

  async health(): Promise<Health> {
    this.healthCount.value += 1;
    throw new Error("health is not part of the scan workflow");
  }
}

function running(
  overrides: Partial<RunHandle> = {},
): RunHandle {
  return {
    runId: "run-1",
    state: "running",
    progress: 0.4,
    stage: "transcribing",
    ...overrides,
  };
}

function doneHandle(overrides: Partial<RunHandle> = {}): RunHandle {
  return {
    runId: "run-1",
    state: "done",
    progress: 1,
    result: {
      chunkId: "chunk-1",
      artifacts: {
        audioKey: "audio/chunk-1.flac",
        audioDurationSec: 630,
        transcriptKey: "transcript/chunk-1.json",
        transcriptHash: "sha256:abc123",
        wordCount: 1_200,
        verified: true,
      },
      candidateCount: 2,
      gpuSeconds: 42,
      computeSeconds: 40,
      audioDurationSec: 630,
      realtimeFactor: 15.75,
      modelId: "large-v2",
      gpu: "L40S",
    },
    ...overrides,
  };
}

const GATE_PERIOD_START = NOW - 86_400_000;

function allowGate(overrides: Partial<DispatchGate> = {}): DispatchGate {
  return {
    async authorize() {
      return {
        ok: true as const,
        approvalId: "approval-gate",
        periodStart: GATE_PERIOD_START,
        remainingUsd: 20,
      };
    },
    async recordMeasured(input) {
      return { usdSpent: input.gpuSeconds * 0.000542 };
    },
    ...overrides,
  };
}

function seed(overrides: Partial<ChunkRecord> = {}): MemorySeed {
  return { chunk: overrides };
}

function run(
  store: MemoryChunkStore,
  gateway: WorkerGateway,
  overrides: {
    steps?: RecordingSteps;
    maxPolls?: number;
    pollInterval?: string;
    asr?: "local" | "modal";
    approvalId?: string;
    /** `null` deliberately omits the gate, to exercise the refusal path. */
    gate?: DispatchGate | null;
    preflight?: () => Promise<void>;
  } = {},
): Promise<ScanWorkflowReport> {
  const asr = overrides.asr ?? "modal";
  const gate =
    overrides.gate === null
      ? undefined
      : overrides.gate ?? (asr === "modal" ? allowGate() : undefined);

  return runScanWorkflow({
    chunkId: "chunk-1",
    gateway,
    store,
    step: overrides.steps ?? new RecordingSteps(),
    now,
    asr,
    ...(overrides.maxPolls === undefined
      ? {}
      : { maxPolls: overrides.maxPolls }),
    ...(overrides.pollInterval === undefined
      ? {}
      : { pollInterval: overrides.pollInterval }),
    ...(overrides.approvalId === undefined
      ? {}
      : { approvalId: overrides.approvalId }),
    ...(gate === undefined ? {} : { gate }),
    ...(overrides.preflight === undefined
      ? {}
      : { preflight: overrides.preflight }),
  });
}

/* -------------------------------------------------------- successful scan */

test("a chunk is dispatched, polled in short steps, and committed", async () => {
  const store = new MemoryChunkStore([seed()]);
  const steps = new RecordingSteps();
  const gateway = new ScriptedGateway({
    polls: [
      running({ stage: "transcribing" }),
      running({ stage: "analysing" }),
      doneHandle(),
    ],
  });

  const report = await run(store, gateway, { steps });

  assert.equal(report.outcome, "completed");
  assert.equal(report.chunkStatus, "COMPLETED");
  assert.equal(report.polls, 3);
  assert.equal(report.runId, "run-1");
  assert.deepEqual(report.slowSteps, []);

  const chunk = store.get("chunk-1");
  assert.ok(chunk);
  assert.equal(chunk.chunk.status, "COMPLETED");
  assert.equal(chunk.chunk.attempts, 1);
  assert.equal(chunk.chunk.audioKey, "audio/chunk-1.flac");
  assert.equal(chunk.chunk.audioDurationSec, 630);
  assert.equal(chunk.chunk.transcriptHash, "sha256:abc123");
  assert.equal(chunk.chunk.wordCount, 1_200);
  assert.equal(chunk.chunk.verifiedAt, NOW);
  assert.equal(chunk.runId, "run-1");

  // The attempt is the idempotency key; the request is exactly the slice, and
  // the gate's approval id replaces the one carried by the event.
  assert.equal(gateway.keys[0], "chunk-1:1");
  assert.deepEqual(gateway.requests[0], {
    sourceId: "source-1",
    chunkId: "chunk-1",
    sectionId: "section-1",
    source: { kind: "UPLOAD", key: "sources/source-1/original" },
    startSec: 0,
    endSec: 630,
    asr: "modal",
    approvalId: "approval-gate",
  });

  // Waiting is step.sleep, never a request held open.
  assert.equal(steps.sleeps.length, 3);
  for (const sleep of steps.sleeps) {
    assert.equal(sleep.duration, DEFAULT_POLL_INTERVAL);
  }

  // Each poll is its own short step, and dispatch happens exactly once.
  const order = report.steps.map((step) => step.id);
  assert.deepEqual(order.slice(0, 5), [
    "claim",
    "authorize",
    "lookup-run",
    "dispatch",
    "record-run",
  ]);
  assert.equal(order.filter((id) => id === "dispatch").length, 1);

  const pollIds = report.steps
    .map((step) => step.id)
    .filter((id) => id.startsWith("poll-"));
  assert.deepEqual(pollIds, ["poll-1", "poll-2", "poll-3"]);
  for (const step of report.steps) {
    assert.ok(
      step.ms < STEP_BUDGET_MS,
      `${step.id} took ${step.ms} ms, beyond the 30 s step budget`,
    );
  }

  assert.equal(store.ops("commitCompleted").length, 1);
});

test("the gate's approval id overrides the event's", async () => {
  const store = new MemoryChunkStore([seed()]);
  const gateway = new ScriptedGateway({ polls: [doneHandle()] });

  await run(store, gateway, { approvalId: "approval-7" });

  assert.equal(gateway.requests[0]?.approvalId, "approval-gate");
});

test("a local scan forwards the event's approval id", async () => {
  const store = new MemoryChunkStore([seed()]);
  const gateway = new ScriptedGateway({ polls: [doneHandle()] });

  await run(store, gateway, {
    approvalId: "approval-7",
    asr: "local",
    gate: null,
  });

  assert.equal(gateway.requests[0]?.approvalId, "approval-7");
});

test("an unknown worker stage does not move the chunk", async () => {
  const store = new MemoryChunkStore([seed()]);
  const gateway = new ScriptedGateway({
    polls: [running({ stage: "warp-speed" }), doneHandle()],
  });

  const report = await run(store, gateway);
  assert.equal(report.outcome, "completed");
  assert.equal(store.ops("setStage").length, 1);
});

test("stages advance forward only", () => {
  assert.equal(stageForHandle(running({ stage: "transcribing" }), "FETCHING"), "TRANSCRIBING");
  assert.equal(stageForHandle(running({ stage: "fetching" }), "ANALYSING"), "ANALYSING");
  assert.equal(stageForHandle(running({ stage: undefined }), "TRANSCRIBING"), "TRANSCRIBING");
  assert.equal(stageForHandle(running({ stage: "gemini" }), "ANALYSING"), "CANDIDATES");
  assert.equal(stageForHandle(running({ stage: "fetching" }), "COMPLETED"), "COMPLETED");

  assert.deepEqual(statusesUpTo("TRANSCRIBING"), [
    "PENDING",
    "FETCHING",
    "TRANSCRIBING",
  ]);
});

/* ------------------------------------------------------------- duplicates */

test("a redelivered event never dispatches a second run", async () => {
  const store = new MemoryChunkStore([seed()]);
  const gateway = new ScriptedGateway({ polls: [doneHandle()] });

  const first = await run(store, gateway);
  const second = await run(store, gateway);

  assert.equal(first.outcome, "completed");
  assert.equal(second.outcome, "terminal");
  assert.equal(gateway.dispatchCount.value, 1);
  assert.equal(store.ops("claim").length, 1);
  assert.equal(store.ops("commitCompleted").length, 1);
});

test("two simultaneous deliveries: exactly one claims and dispatches", async () => {
  const store = new MemoryChunkStore([seed()]);
  const gateway = new ScriptedGateway({ polls: [doneHandle()] });

  const outcomes = await Promise.all([
    run(store, gateway),
    run(store, gateway),
  ]);

  const summary = outcomes.map((report) => report.outcome).sort();
  assert.deepEqual(summary, ["busy", "completed"]);
  assert.equal(gateway.dispatchCount.value, 1);
  assert.equal(gateway.keys.length, 1);
});

test("losing the run-id compare-and-set stops the workflow before polling", async () => {
  const store = new MemoryChunkStore([seed()]);
  store.setRun = async () => false;
  const gateway = new ScriptedGateway({ polls: [doneHandle()] });

  const report = await run(store, gateway);

  assert.equal(report.outcome, "superseded");
  assert.equal(report.polls, 0);
  assert.equal(store.ops("setStage").length, 0);
  assert.equal(store.ops("commitCompleted").length, 0);
});

test("a late result from a superseded run is ignored", () => {
  const chunk = new MemoryChunkStore([seed()]).get("chunk-1")!.chunk;

  const transition = applyRunState(
    { chunk: { ...chunk, status: "ANALYSING" }, runId: "run-2" },
    doneHandle({ runId: "run-1" }),
    NOW,
  );

  assert.deepEqual(transition, { kind: "ignored", reason: "stale-run" });
});

test("a terminal chunk ignores every late response", () => {
  const chunk = new MemoryChunkStore([
    seed({ status: "COMPLETED" }),
  ]).get("chunk-1")!.chunk;

  const transition = applyRunState(
    { chunk, runId: "run-1" },
    doneHandle(),
    NOW,
  );

  assert.deepEqual(transition, { kind: "ignored", reason: "terminal" });
});

/* ----------------------------------------------------------------- failure */

test("a worker that never finishes is a deadline, not a hung step", async () => {
  const store = new MemoryChunkStore([seed()]);
  const steps = new RecordingSteps();
  const gateway = new ScriptedGateway({
    polls: [running(), running(), running(), running(), running()],
  });

  const report = await run(store, gateway, {
    steps,
    maxPolls: 3,
    pollInterval: "20s",
  });

  assert.equal(report.outcome, "failed");
  assert.match(report.error ?? "", /did not finish within 3 polls/);
  assert.equal(report.polls, 3);
  assert.deepEqual(gateway.cancelled, ["run-1"]);
  assert.deepEqual(report.slowSteps, []);

  const chunk = store.get("chunk-1")!;
  assert.equal(chunk.chunk.status, "FAILED");
  assert.match(chunk.lastError ?? "", /did not finish/);
  // Still retryable: the attempt counter, not the deadline, owns the limit.
  assert.ok(chunk.chunk.attempts < chunk.chunk.maxAttempts);
  assert.equal(chunk.chunk.audioKey, null);
});

test("a dispatch rejection fails the attempt without polling", async () => {
  const store = new MemoryChunkStore([seed()]);
  const gateway = new ScriptedGateway({
    dispatch: () => new GatewayRejectedError(422, "range is not downloadable"),
  });

  const report = await run(store, gateway);

  assert.equal(report.outcome, "failed");
  assert.match(report.error ?? "", /range is not downloadable/);
  assert.equal(report.polls, 0);
  assert.equal(store.ops("fail").length, 1);

  const chunk = store.get("chunk-1")!;
  assert.equal(chunk.chunk.status, "FAILED");
  assert.match(chunk.lastError ?? "", /dispatch failed/);
});

test("a worker that reports failed at dispatch is recorded as failed", async () => {
  const store = new MemoryChunkStore([seed()]);
  const gateway = new ScriptedGateway({
    dispatch: () => ({
      runId: "run-1",
      state: "failed",
      progress: 0,
      error: "monthly credit cap reached",
    }),
  });

  const report = await run(store, gateway);

  assert.equal(report.outcome, "failed");
  assert.equal(report.polls, 0);
  const chunk = store.get("chunk-1")!;
  assert.equal(chunk.chunk.status, "FAILED");
  assert.match(chunk.lastError ?? "", /credit cap/);
});

test("transient poll errors are retried, then a run is declared failed", async () => {
  const recovered = new MemoryChunkStore([seed()]);
  const recoveredGateway = new ScriptedGateway({
    polls: [new Error("socket hang up"), new Error("ECONNRESET"), doneHandle()],
  });

  const ok = await run(recovered, recoveredGateway);
  assert.equal(ok.outcome, "completed");
  assert.equal(ok.polls, 3);

  const broken = new MemoryChunkStore([seed()]);
  const brokenGateway = new ScriptedGateway({
    polls: [new Error("socket hang up"), new Error("ECONNRESET"), new Error("timeout")],
  });

  const failed = await run(broken, brokenGateway);
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.polls, MAX_CONSECUTIVE_POLL_ERRORS);
  assert.match(failed.error ?? "", /polling failed 3 times/);
  assert.deepEqual(brokenGateway.cancelled, ["run-1"]);
  assert.equal(broken.get("chunk-1")!.chunk.status, "FAILED");
});

test("a cancellation from the worker is terminal and not retried", async () => {
  const store = new MemoryChunkStore([seed()]);
  const gateway = new ScriptedGateway({
    polls: [{ runId: "run-1", state: "cancelled", progress: 0.2, error: "operator stopped it" }],
  });

  const report = await run(store, gateway);

  assert.equal(report.outcome, "skipped");
  const chunk = store.get("chunk-1")!;
  assert.equal(chunk.chunk.status, "SKIPPED");
  assert.match(chunk.lastError ?? "", /operator stopped it/);
});

test("a corrupt slice is refused before the worker is called", async () => {
  const store = new MemoryChunkStore([
    { slice: { startSec: 630, endSec: 630 }, chunk: {} },
  ]);
  const gateway = new ScriptedGateway({ polls: [doneHandle()] });

  const report = await run(store, gateway);

  assert.equal(report.outcome, "failed");
  assert.match(report.error ?? "", /endSec must be greater than startSec/);
  assert.equal(gateway.dispatchCount.value, 0);
  // Build failure happened before dispatch, so the attempt is released rather
  // than consumed.
  const chunk = store.get("chunk-1")!;
  assert.equal(chunk.chunk.status, "PENDING");
  assert.equal(chunk.chunk.attempts, 0);
});

/* ------------------------------------------------- authorised dispatch */

test("modal ASR without a gate refuses before claiming", async () => {
  const store = new MemoryChunkStore([seed()]);
  const steps = new RecordingSteps();
  const gateway = new ScriptedGateway({ polls: [doneHandle()] });

  const report = await run(store, gateway, { gate: null, steps });

  assert.equal(report.outcome, "failed");
  assert.match(report.error ?? "", /dispatch gate/);
  assert.deepEqual(steps.runs, []);
  assert.equal(gateway.dispatchCount.value, 0);
  const chunk = store.get("chunk-1")!;
  assert.equal(chunk.chunk.status, "PENDING");
  assert.equal(chunk.chunk.attempts, 0);
});

test("a preflight refusal changes no chunk state and claims nothing", async () => {
  const store = new MemoryChunkStore([seed()]);
  const steps = new RecordingSteps();
  const gateway = new ScriptedGateway({ polls: [doneHandle()] });

  const report = await run(store, gateway, {
    steps,
    preflight: async () => {
      throw new Error("worker is not ready: ffmpeg is missing");
    },
  });

  assert.equal(report.outcome, "not-ready");
  assert.match(report.error ?? "", /ffmpeg is missing/);
  assert.deepEqual(steps.runs, ["preflight"]);
  assert.equal(gateway.dispatchCount.value, 0);
  const chunk = store.get("chunk-1")!;
  assert.equal(chunk.chunk.status, "PENDING");
  assert.equal(chunk.chunk.attempts, 0);
});

test("an authorization refusal releases the claim without dispatching", async () => {
  const store = new MemoryChunkStore([seed()]);
  const gateway = new ScriptedGateway({ polls: [doneHandle()] });
  const gate = allowGate({
    async authorize() {
      return { ok: false as const, reason: "cap", message: "monthly cap reached" };
    },
  });

  const report = await run(store, gateway, { gate });

  assert.equal(report.outcome, "refused");
  assert.match(report.error ?? "", /monthly cap reached/);
  assert.equal(gateway.dispatchCount.value, 0);
  assert.equal(store.ops("release").length, 1);
  // A refusal must not consume an attempt.
  const chunk = store.get("chunk-1")!;
  assert.equal(chunk.chunk.status, "PENDING");
  assert.equal(chunk.chunk.attempts, 0);
});

test("a lost dispatch response is recovered by the chunk lookup", async () => {
  const store = new MemoryChunkStore([seed()]);
  const gateway = new ScriptedGateway({
    dispatch: () => {
      throw new Error("socket closed before the response");
    },
    // First lookup (before dispatch) finds nothing; the recovery lookup finds
    // the run the worker accepted before the reply was lost.
    lookups: [null, doneHandle()],
  });

  const report = await run(store, gateway);

  assert.equal(report.outcome, "completed");
  assert.equal(report.adopted, true);
  assert.equal(gateway.dispatchCount.value, 1);
  assert.equal(store.ops("commitCompleted").length, 1);
  assert.equal(store.get("chunk-1")!.runId, "run-1");
});

test("an existing live run is adopted instead of dispatched again", async () => {
  const store = new MemoryChunkStore([seed()]);
  const gateway = new ScriptedGateway({
    lookups: [running({ runId: "run-existing" })],
    polls: [doneHandle({ runId: "run-existing" })],
  });

  const report = await run(store, gateway);

  assert.equal(report.outcome, "completed");
  assert.equal(report.adopted, true);
  assert.equal(gateway.dispatchCount.value, 0);
  assert.equal(store.get("chunk-1")!.runId, "run-existing");
});

test("measured usage is recorded before the chunk is committed", async () => {
  const store = new MemoryChunkStore([seed()]);
  const steps = new RecordingSteps();
  const gateway = new ScriptedGateway({ polls: [doneHandle()] });
  const recorded: Array<{ gpuSeconds: number; idempotencyKey?: string }> = [];
  const gate = allowGate({
    async recordMeasured(input) {
      recorded.push({
        gpuSeconds: input.gpuSeconds,
        ...(input.idempotencyKey === undefined
          ? {}
          : { idempotencyKey: input.idempotencyKey }),
      });
      return { usdSpent: 0.0123 };
    },
  });

  const report = await run(store, gateway, { steps, gate });

  assert.equal(report.outcome, "completed");
  assert.deepEqual(recorded, [
    { gpuSeconds: 42, idempotencyKey: "modal-measured:run-1" },
  ]);
  assert.equal(report.measuredUsd, 0.0123);

  const order = steps.runs;
  assert.ok(order.indexOf("record-measured") < order.indexOf("commit-completed"));
});

test("a done run with zero GPU seconds fails instead of committing", async () => {
  const store = new MemoryChunkStore([seed()]);
  const gateway = new ScriptedGateway({
    polls: [
      doneHandle({
        result: { ...doneHandle().result!, gpuSeconds: 0 },
      }),
    ],
  });

  const report = await run(store, gateway);

  assert.equal(report.outcome, "failed");
  assert.deepEqual(report.missing, ["gpuSeconds"]);
  assert.equal(store.ops("commitCompleted").length, 0);
  assert.equal(store.get("chunk-1")!.chunk.status, "FAILED");
});

test("a ledger failure fails the chunk before commit", async () => {
  const store = new MemoryChunkStore([seed()]);
  const gateway = new ScriptedGateway({ polls: [doneHandle()] });
  const gate = allowGate({
    async recordMeasured() {
      throw new Error("ledger write timed out");
    },
  });

  const report = await run(store, gateway, { gate });

  assert.equal(report.outcome, "failed");
  assert.match(report.error ?? "", /could not be recorded/);
  assert.equal(store.ops("commitCompleted").length, 0);
  assert.equal(store.get("chunk-1")!.chunk.status, "FAILED");
});

/* -------------------------------------------------- incomplete artefacts */

test("done without a result cannot complete a chunk", async () => {
  const store = new MemoryChunkStore([seed()]);
  const gateway = new ScriptedGateway({
    polls: [{ ...doneHandle(), result: undefined }],
  });

  const report = await run(store, gateway);

  assert.equal(report.outcome, "failed");
  assert.deepEqual(report.missing, ["result"]);
  assert.notEqual(store.get("chunk-1")!.chunk.status, "COMPLETED");
  assert.equal(store.ops("commitCompleted").length, 0);
});

test("an unverified segment cannot complete a chunk", async () => {
  const store = new MemoryChunkStore([seed()]);
  const handle = doneHandle();
  const gateway = new ScriptedGateway({
    polls: [
      {
        ...handle,
        result: {
          ...handle.result!,
          artifacts: { ...handle.result!.artifacts, verified: false },
        },
      },
    ],
  });

  const report = await run(store, gateway);

  assert.equal(report.outcome, "failed");
  assert.deepEqual(report.missing, ["verification"]);
  assert.equal(store.get("chunk-1")!.chunk.status, "FAILED");
});

test("a result for another chunk is refused", async () => {
  const store = new MemoryChunkStore([seed()]);
  const handle = doneHandle();
  const gateway = new ScriptedGateway({
    polls: [
      {
        ...handle,
        result: { ...handle.result!, chunkId: "chunk-2" },
      },
    ],
  });

  const report = await run(store, gateway);

  assert.equal(report.outcome, "failed");
  assert.deepEqual(report.missing, ["resultChunkIdMismatch"]);
});

test("a duration mismatch cannot complete a chunk", async () => {
  const store = new MemoryChunkStore([seed()]);
  const handle = doneHandle();
  const gateway = new ScriptedGateway({
    polls: [
      {
        ...handle,
        result: {
          ...handle.result!,
          artifacts: { ...handle.result!.artifacts, audioDurationSec: 600 },
        },
      },
    ],
  });

  const report = await run(store, gateway);

  assert.equal(report.outcome, "failed");
  assert.deepEqual(report.missing, ["audioDurationMismatch"]);
  assert.equal(store.get("chunk-1")!.chunk.status, "FAILED");
});

test("the store itself refuses to commit an incomplete chunk", async () => {
  const store = new MemoryChunkStore([seed()]);
  await store.claim("chunk-1", NOW);
  await store.setRun("chunk-1", "run-1", 1);

  const partial = store.get("chunk-1")!.chunk;
  const commit = await store.commitCompleted(
    "chunk-1",
    "run-1",
    { ...partial, status: "CANDIDATES", verifiedAt: NOW },
    NOW,
  );

  assert.equal(commit.ok, false);
  assert.ok(commit.ok === false && commit.reason === "incomplete");
  assert.notEqual(store.get("chunk-1")!.chunk.status, "COMPLETED");
});

/* ------------------------------------------------------------ misc limits */

test("the poll budget is fifteen minutes", () => {
  assert.equal(DEFAULT_MAX_POLLS, 45);
  assert.equal(DEFAULT_POLL_INTERVAL, "20s");
  assert.equal(45 * 20_000, 15 * 60_000);
});

test("building a request validates the stored slice", () => {
  const claimed = {
    chunk: new MemoryChunkStore([seed()]).get("chunk-1")!.chunk,
    slice: {
      sourceId: "source-1",
      sectionId: "section-1",
      startSec: 10,
      endSec: 20,
      sourceKind: "UPLOAD" as const,
      sourceUrl: null,
    },
    runId: null,
  };

  assert.deepEqual(buildScanRequest(claimed, { asr: "local" }), {
    sourceId: "source-1",
    chunkId: "chunk-1",
    sectionId: "section-1",
    source: { kind: "UPLOAD", key: "sources/source-1/original" },
    startSec: 10,
    endSec: 20,
    asr: "local",
  });
});

test("a YouTube locator is built from the canonical URL", () => {
  const claimed = {
    chunk: new MemoryChunkStore([seed()]).get("chunk-1")!.chunk,
    slice: {
      sourceId: "source-1",
      sectionId: "section-1",
      startSec: 10,
      endSec: 20,
      sourceKind: "YOUTUBE" as const,
      sourceUrl: "https://www.youtube.com/watch?v=abc123",
    },
    runId: null,
  };

  assert.deepEqual(buildScanRequest(claimed, { asr: "local" }).source, {
    kind: "YOUTUBE",
    url: "https://www.youtube.com/watch?v=abc123",
  });
});

test("an off-allowlist URL is refused before dispatch", () => {
  const claimed = {
    chunk: new MemoryChunkStore([seed()]).get("chunk-1")!.chunk,
    slice: {
      sourceId: "source-1",
      sectionId: "section-1",
      startSec: 10,
      endSec: 20,
      sourceKind: "TWITCH" as const,
      sourceUrl: "https://evil.example/videos/1",
    },
    runId: null,
  };

  assert.throws(
    () => buildScanRequest(claimed, { asr: "local" }),
    /outside the allowlist/,
  );
});
