/**
 * Dispatch-and-poll for one chunk.
 *
 * The failure this module exists to prevent: holding one HTTP request open for
 * the length of a chunk. A Modal call can take minutes, Inngest's HTTP layer
 * gives up long before that, and the worker keeps burning credits with nobody
 * listening.
 *
 * So the shape here is fixed:
 *
 *   claim -> dispatch (returns a runId immediately) -> sleep 20 s -> poll
 *          -> repeat -> commit
 *
 * Every `step.run` is one short request. Waiting happens in `step.sleep`, which
 * is durable, free and does not occupy a connection. A worker that never
 * finishes is a deadline, not a hung step.
 *
 * Nothing in this file imports Prisma, env or the network, so the whole
 * decision surface is testable with a fake gateway and an in-memory store.
 */

import {
  DEFAULT_STALE_MS,
  completeChunk,
  idempotencyKey,
  isTerminal,
  reconcile,
} from "./chunk-state.ts";
import type {
  ChunkRecord,
  ChunkStatus,
  ClaimFailure,
} from "./chunk-state.ts";
import {
  isTerminalRun,
  parseOrThrow,
  ScanChunkRequestSchema,
} from "../contracts.ts";
import type {
  AsrEngine,
  RunHandle,
  ScanChunkRequest,
} from "../contracts.ts";
import type { WorkerGateway } from "../../server/gateway.ts";

/* --------------------------------------------------------------- step model */

/** The two Inngest primitives this workflow needs, structurally typed. */
export interface StepRunner {
  run<T>(id: string, fn: () => Promise<T>): Promise<T>;
  sleep(id: string, duration: string): Promise<void>;
}

export interface StepRecord {
  id: string;
  ms: number;
}

/** No step may hold a request open longer than this, by design. */
export const STEP_BUDGET_MS = 30_000;

/** 45 polls × 20 s = 15 min, the same window reconcile treats as stale. */
export const DEFAULT_POLL_INTERVAL = "20s";
export const DEFAULT_MAX_POLLS = 45;

/** Transient poll failures tolerated before the attempt is declared failed. */
export const MAX_CONSECUTIVE_POLL_ERRORS = 3;

/* ------------------------------------------------------------------- store */

export interface ScanSlice {
  sourceId: string;
  startSec: number;
  endSec: number;
}

export interface ClaimedScan {
  chunk: ChunkRecord;
  slice: ScanSlice;
  runId: string | null;
}

export type ClaimScanResult =
  | { ok: true; claimed: ClaimedScan }
  | { ok: false; reason: ClaimFailure | "missing" };

export interface ScanRunState {
  chunk: ChunkRecord;
  runId: string | null;
}

export type CommitResult =
  | { ok: true }
  | { ok: false; reason: "incomplete"; missing: string[] }
  | { ok: false; reason: "superseded" };

/**
 * Persistence boundary. Implementations must make each method a single atomic
 * operation — compare-and-set on the fields named in the signature — because
 * Inngest delivers events at least once.
 */
export interface ChunkRunStore {
  claim(chunkId: string, now: number): Promise<ClaimScanResult>;

  /** Attach the run to the attempt that dispatched it. False = lost ownership. */
  setRun(chunkId: string, runId: string, attempts: number): Promise<boolean>;

  /** Persist a stage transition. False = another attempt owns the chunk now. */
  setStage(
    chunkId: string,
    runId: string,
    stage: ChunkStatus,
    now: number,
  ): Promise<boolean>;

  /** Write COMPLETED **and** every artefact in one atomic update. */
  commitCompleted(
    chunkId: string,
    runId: string,
    completed: ChunkRecord,
    now: number,
  ): Promise<CommitResult>;

  fail(
    chunkId: string,
    runId: string | null,
    error: string,
    now: number,
  ): Promise<boolean>;

  skip(
    chunkId: string,
    runId: string | null,
    reason: string,
  ): Promise<boolean>;
}

/* -------------------------------------------------------------- transitions */

const STATUS_RANK: Record<ChunkStatus, number> = {
  PENDING: 0,
  FETCHING: 1,
  TRANSCRIBING: 2,
  ANALYSING: 3,
  CANDIDATES: 4,
  COMPLETED: 5,
  FAILED: 5,
  SKIPPED: 5,
};

/** Stages a live scan may move through, in order. */
export const PROGRESS_STATUSES: readonly ChunkStatus[] = [
  "PENDING",
  "FETCHING",
  "TRANSCRIBING",
  "ANALYSING",
  "CANDIDATES",
];

/** Statuses a stage write is allowed to start from, so progress never regresses. */
export function statusesUpTo(stage: ChunkStatus): ChunkStatus[] {
  const limit = STATUS_RANK[stage];
  return PROGRESS_STATUSES.filter((status) => STATUS_RANK[status] <= limit);
}

const STAGE_ALIASES: Record<string, ChunkStatus> = {
  fetch: "FETCHING",
  fetching: "FETCHING",
  download: "FETCHING",
  downloading: "FETCHING",
  asr: "TRANSCRIBING",
  transcribe: "TRANSCRIBING",
  transcribing: "TRANSCRIBING",
  whisper: "TRANSCRIBING",
  analyse: "ANALYSING",
  analysing: "ANALYSING",
  analyze: "ANALYSING",
  analyzing: "ANALYSING",
  analysis: "ANALYSING",
  signals: "ANALYSING",
  candidates: "CANDIDATES",
  discovery: "CANDIDATES",
  gemini: "CANDIDATES",
  ranking: "CANDIDATES",
};

/**
 * Map a worker-reported stage onto the local enum, forward only. An unknown
 * word is not allowed to move a chunk; a stale poll is not allowed to walk it
 * backwards after a newer one has advanced it.
 */
export function stageForHandle(
  handle: RunHandle,
  current: ChunkStatus,
): ChunkStatus {
  if (isTerminal(current)) return current;

  const reported = handle.stage?.trim().toLowerCase();
  if (reported === undefined) return current;

  const mapped = STAGE_ALIASES[reported];
  if (mapped === undefined) return current;

  return STATUS_RANK[mapped] > STATUS_RANK[current] ? mapped : current;
}

export type RunTransition =
  | { kind: "running"; stage: ChunkStatus }
  | { kind: "completed"; chunk: ChunkRecord }
  | { kind: "incomplete"; missing: string[] }
  | { kind: "failed"; error: string }
  | { kind: "cancelled"; error: string }
  | { kind: "ignored"; reason: "terminal" | "stale-run" };

/**
 * The single decision point for "what does this status response mean?".
 *
 * `done` is never trusted on its own: the result must exist, belong to this
 * chunk, carry the worker's verification flag, and pass the completeness check
 * (artefacts, word count, duration within tolerance). Anything short of that is
 * `incomplete` and becomes a retryable failure at the call site.
 */
export function applyRunState(
  state: ScanRunState,
  handle: RunHandle,
  now: number,
): RunTransition {
  if (isTerminal(state.chunk.status)) {
    return { kind: "ignored", reason: "terminal" };
  }
  // A late response from an attempt that has already been superseded must not
  // be able to write anything.
  if (state.runId !== null && state.runId !== handle.runId) {
    return { kind: "ignored", reason: "stale-run" };
  }

  switch (handle.state) {
    case "queued":
    case "running":
      return { kind: "running", stage: stageForHandle(handle, state.chunk.status) };
    case "failed":
      return { kind: "failed", error: handle.error ?? "worker reported failure" };
    case "cancelled":
      return { kind: "cancelled", error: handle.error ?? "run cancelled" };
    case "done":
      return completeFromResult(state.chunk, handle, now);
  }
}

function completeFromResult(
  chunk: ChunkRecord,
  handle: RunHandle,
  now: number,
): RunTransition {
  const result = handle.result;
  if (result === undefined) {
    return { kind: "incomplete", missing: ["result"] };
  }
  if (result.chunkId !== chunk.id) {
    return { kind: "incomplete", missing: ["resultChunkIdMismatch"] };
  }

  const artifacts = result.artifacts;
  const merged: ChunkRecord = {
    ...chunk,
    status: "CANDIDATES",
    audioKey: artifacts.audioKey,
    audioDurationSec: artifacts.audioDurationSec,
    transcriptKey: artifacts.transcriptKey,
    transcriptHash: artifacts.transcriptHash,
    wordCount: artifacts.wordCount,
    // A worker that did not verify its segment leaves this null, and
    // `canComplete` then refuses the chunk.
    verifiedAt: artifacts.verified ? now : null,
    audioBytes: artifacts.audioBytes ?? chunk.audioBytes ?? null,
    sceneCount: artifacts.sceneCount ?? chunk.sceneCount ?? null,
    rmsPeak: artifacts.rmsPeak ?? chunk.rmsPeak ?? null,
  };

  const check = completeChunk(merged, now);
  if (!check.ok) return { kind: "incomplete", missing: check.missing };
  return { kind: "completed", chunk: check.chunk };
}

/* ------------------------------------------------------------------ request */

/**
 * Build the wire request from the stored slice. Validated here so a corrupt row
 * fails with a readable message before it reaches the worker.
 */
export function buildScanRequest(
  claimed: ClaimedScan,
  options: { asr: AsrEngine; approvalId?: string },
): ScanChunkRequest {
  const request: ScanChunkRequest = {
    sourceId: claimed.slice.sourceId,
    chunkId: claimed.chunk.id,
    startSec: claimed.slice.startSec,
    endSec: claimed.slice.endSec,
    asr: options.asr,
    ...(options.approvalId === undefined ? {} : { approvalId: options.approvalId }),
  };

  return parseOrThrow(ScanChunkRequestSchema, request, "ScanChunkRequest");
}

/* ----------------------------------------------------------------- workflow */

export type ScanOutcomeCode =
  | "completed"
  | "failed"
  | "skipped"
  | "busy"
  | "terminal"
  | "exhausted"
  | "superseded"
  | "missing";

export interface ScanWorkflowReport {
  chunkId: string;
  outcome: ScanOutcomeCode;
  runId: string | null;
  polls: number;
  steps: StepRecord[];
  /** Step ids that overran the 30 s budget. Should always be empty. */
  slowSteps: string[];
  chunkStatus?: ChunkStatus;
  missing?: string[];
  error?: string;
}

export interface ScanWorkflowInput {
  chunkId: string;
  gateway: WorkerGateway;
  store: ChunkRunStore;
  step: StepRunner;
  now?: () => number;
  asr?: AsrEngine;
  approvalId?: string;
  maxPolls?: number;
  pollInterval?: string;
  /** Real-clock step budget; the business clock is `now`. */
  stepBudgetMs?: number;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

export async function runScanWorkflow(
  input: ScanWorkflowInput,
): Promise<ScanWorkflowReport> {
  const now = input.now ?? Date.now;
  const maxPolls = input.maxPolls ?? DEFAULT_MAX_POLLS;
  const pollInterval = input.pollInterval ?? DEFAULT_POLL_INTERVAL;
  const stepBudgetMs = input.stepBudgetMs ?? STEP_BUDGET_MS;

  const steps: StepRecord[] = [];

  const stepRun = async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
    const startedAt = Date.now();
    const value = await input.step.run(id, fn);
    steps.push({ id, ms: Date.now() - startedAt });
    return value;
  };

  const report = (
    outcome: ScanOutcomeCode,
    extra: Partial<ScanWorkflowReport> = {},
  ): ScanWorkflowReport => ({
    chunkId: input.chunkId,
    outcome,
    runId: null,
    polls: 0,
    steps,
    slowSteps: steps
      .filter((step) => step.ms > stepBudgetMs)
      .map((step) => step.id),
    ...extra,
  });

  /* ---------------------------------------------------------------- claim */

  const claim = await stepRun("claim", () =>
    input.store.claim(input.chunkId, now()),
  );

  if (!claim.ok) {
    switch (claim.reason) {
      case "busy":
        return report("busy");
      case "terminal":
        return report("terminal");
      case "exhausted":
        return report("exhausted");
      case "missing":
        return report("missing", { error: `chunk ${input.chunkId} not found` });
    }
  }

  const claimed = claim.claimed;
  const attemptChunk = claimed.chunk;
  const runLabel = idempotencyKey(attemptChunk);

  let request: ScanChunkRequest;
  try {
    request = buildScanRequest(claimed, {
      asr: input.asr ?? "modal",
      ...(input.approvalId === undefined
        ? {}
        : { approvalId: input.approvalId }),
    });
  } catch (error) {
    const message = describeError(error);
    await stepRun("record-bad-request", () =>
      input.store.fail(input.chunkId, null, message, now()),
    );
    return report("failed", { error: message });
  }

  /* ------------------------------------------------------------- dispatch */

  let handle: RunHandle;
  try {
    handle = await stepRun("dispatch", () =>
      input.gateway.scanChunk(request, runLabel),
    );
  } catch (error) {
    const message = `dispatch failed: ${describeError(error)}`;
    await stepRun("record-dispatch-failure", () =>
      input.store.fail(input.chunkId, null, message, now()),
    );
    return report("failed", { error: message });
  }

  // Bind the run to this attempt. If the CAS loses, a newer attempt already
  // owns the chunk and this workflow must not touch it again.
  const owned = await stepRun("record-run", () =>
    input.store.setRun(input.chunkId, handle.runId, attemptChunk.attempts),
  );
  if (!owned) {
    return report("superseded", { runId: handle.runId });
  }

  let state: ScanRunState = { chunk: attemptChunk, runId: handle.runId };
  let current = handle;
  let polls = 0;
  let consecutiveErrors = 0;

  /* ----------------------------------------------------------------- poll */

  while (!isTerminalRun(current.state) && polls < maxPolls) {
    await input.step.sleep(`poll-wait-${polls + 1}`, pollInterval);
    polls += 1;

    try {
      current = await stepRun(`poll-${polls}`, () =>
        input.gateway.getRun(handle.runId),
      );
      consecutiveErrors = 0;
    } catch (error) {
      consecutiveErrors += 1;
      if (consecutiveErrors < MAX_CONSECUTIVE_POLL_ERRORS) continue;

      const message =
        `polling failed ${consecutiveErrors} times: ${describeError(error)}`;
      await cancelQuietly(input, handle.runId, stepRun);
      await stepRun("record-poll-failure", () =>
        input.store.fail(input.chunkId, handle.runId, message, now()),
      );
      return report("failed", { runId: handle.runId, polls, error: message });
    }

    if (isTerminalRun(current.state)) break;

    const transition = applyRunState(state, current, now());
    if (transition.kind === "ignored") {
      return report("superseded", { runId: handle.runId, polls });
    }
    if (transition.kind !== "running") break;

    // Persist progress. Losing this CAS means another attempt took over.
    const persisted = await stepRun(`stage-${polls}`, () =>
      input.store.setStage(
        input.chunkId,
        handle.runId,
        transition.stage,
        now(),
      ),
    );
    if (!persisted) {
      return report("superseded", { runId: handle.runId, polls });
    }
    state = { chunk: { ...state.chunk, status: transition.stage }, runId: handle.runId };
  }

  /* --------------------------------------------------------------- commit */

  if (!isTerminalRun(current.state)) {
    // The deadline, not a hung request. Cancel best-effort, then record a
    // retryable failure: reconcile owns the next attempt.
    const message =
      `run ${handle.runId} did not finish within ${maxPolls} polls ` +
      `(${pollInterval} each)`;
    await cancelQuietly(input, handle.runId, stepRun);
    await stepRun("record-timeout", () =>
      input.store.fail(input.chunkId, handle.runId, message, now()),
    );
    return report("failed", { runId: handle.runId, polls, error: message });
  }

  const transition = applyRunState(state, current, now());

  switch (transition.kind) {
    case "ignored":
      return report("superseded", { runId: handle.runId, polls });

    case "completed": {
      const commit = await stepRun("commit-completed", () =>
        input.store.commitCompleted(
          input.chunkId,
          handle.runId,
          transition.chunk,
          now(),
        ),
      );
      if (!commit.ok) {
        if (commit.reason === "superseded") {
          return report("superseded", { runId: handle.runId, polls });
        }
        const missing = commit.missing;
        const message = `worker reported done but the result is incomplete: ${missing.join(", ")}`;
        await stepRun("record-incomplete", () =>
          input.store.fail(input.chunkId, handle.runId, message, now()),
        );
        return report("failed", {
          runId: handle.runId,
          polls,
          missing,
          error: message,
          chunkStatus: "FAILED",
        });
      }
      return report("completed", {
        runId: handle.runId,
        polls,
        chunkStatus: "COMPLETED",
      });
    }

    case "incomplete": {
      const message = `worker reported done but the result is incomplete: ${transition.missing.join(", ")}`;
      await stepRun("record-incomplete", () =>
        input.store.fail(input.chunkId, handle.runId, message, now()),
      );
      return report("failed", {
        runId: handle.runId,
        polls,
        missing: transition.missing,
        error: message,
        chunkStatus: "FAILED",
      });
    }

    case "failed": {
      await stepRun("record-worker-failure", () =>
        input.store.fail(
          input.chunkId,
          handle.runId,
          transition.error,
          now(),
        ),
      );
      return report("failed", {
        runId: handle.runId,
        polls,
        error: transition.error,
        chunkStatus: "FAILED",
      });
    }

    case "cancelled": {
      // An explicit cancel is a decision, not an error: retrying it would
      // ignore the operator. SKIPPED is terminal, so reconcile leaves it alone.
      const reason = `run cancelled: ${transition.error}`;
      await stepRun("record-cancelled", () =>
        input.store.skip(input.chunkId, handle.runId, reason),
      );
      return report("skipped", {
        runId: handle.runId,
        polls,
        error: transition.error,
        chunkStatus: "SKIPPED",
      });
    }

    case "running":
      // Unreachable: the loop only exits on a terminal state. Kept exhaustive.
      return report("failed", {
        runId: handle.runId,
        polls,
        error: "workflow ended while the run was still active",
      });
  }
}

async function cancelQuietly(
  input: ScanWorkflowInput,
  runId: string,
  stepRun: <T>(id: string, fn: () => Promise<T>) => Promise<T>,
): Promise<void> {
  try {
    await stepRun("cancel-run", () => input.gateway.cancelRun(runId));
  } catch {
    // Cancellation is housekeeping. The state machine, not the worker, is what
    // prevents a late result from being accepted.
  }
}

/* -------------------------------------------------------------- reconcile */

export interface StoredChunk {
  chunk: ChunkRecord;
  runId: string | null;
  lastError: string | null;
}

export interface ReconcileStore {
  /** Non-terminal chunks, most-stale first. Bounded by `limit`. */
  listNonTerminal(limit: number): Promise<StoredChunk[]>;

  /**
   * Atomic compare-and-set: only move the chunk if status/attempts/startedAt
   * still match the snapshot. One winner per stale chunk, always.
   */
  requeue(target: StoredChunk, now: number, reason: string): Promise<boolean>;

  /** Mark attempts exhausted once; repeated ticks report nothing new. */
  markExhausted(target: StoredChunk): Promise<boolean>;
}

export interface ReconcileDeps {
  store: ReconcileStore;
  /** Optional: used only to cancel an abandoned run before requeueing. */
  gateway?: Pick<WorkerGateway, "cancelRun">;
  /** Enqueue the next attempt. Must not be assumed to succeed. */
  emit: (chunkId: string) => Promise<void>;
  now?: () => number;
  staleMs?: number;
  limit?: number;
}

export interface ReconcileReport {
  scanned: number;
  requeued: Array<{ chunkId: string; attempts: number }>;
  exhausted: string[];
  /** Failed chunks still inside their backoff window. */
  waiting: number;
  active: number;
  /** Stale chunks another reconciler moved first. */
  lostRaces: string[];
  exhaustedUpdates: string[];
  cancelFailures: Array<{ chunkId: string; runId: string; error: string }>;
  emitFailures: Array<{ chunkId: string; error: string }>;
}

export const DEFAULT_RECONCILE_LIMIT = 200;

/**
 * One reconciliation tick.
 *
 * Order matters: cancel the abandoned run *before* making the chunk claimable,
 * so two runs for the same chunk are not deliberately started. If cancelling
 * fails we still requeue — a dead worker must not be able to strand a chunk —
 * and the runId CAS in `setRun`/`setStage`/`commitCompleted` means a late result
 * from the old run can never be written.
 */
export async function runReconcile(
  deps: ReconcileDeps,
): Promise<ReconcileReport> {
  const now = deps.now ?? Date.now;
  const staleMs = deps.staleMs ?? DEFAULT_STALE_MS;
  const limit = deps.limit ?? DEFAULT_RECONCILE_LIMIT;
  const at = now();

  const stored = await deps.store.listNonTerminal(limit);
  const byId = new Map(stored.map((entry) => [entry.chunk.id, entry]));

  const plan = reconcile(
    stored.map((entry) => entry.chunk),
    at,
    staleMs,
    { backoff: true },
  );

  const report: ReconcileReport = {
    scanned: stored.length,
    requeued: [],
    exhausted: plan.exhausted,
    waiting: 0,
    active: 0,
    lostRaces: [],
    exhaustedUpdates: [],
    cancelFailures: [],
    emitFailures: [],
  };

  // Classify the chunks the pure planner left alone, for an honest report.
  for (const entry of stored) {
    const chunk = entry.chunk;
    if (isTerminal(chunk.status)) continue;

    // A failed chunk inside its backoff is waiting for its scheduled retry,
    // not active. The planner reports it as `active` so no shape changes.
    if (chunk.status === "FAILED" && chunk.attempts < chunk.maxAttempts) {
      if (!plan.requeue.includes(chunk.id)) report.waiting += 1;
      continue;
    }

    if (plan.active.includes(chunk.id)) report.active += 1;
  }

  for (const chunkId of plan.exhausted) {
    const target = byId.get(chunkId);
    if (target === undefined) continue;
    const updated = await deps.store.markExhausted(target);
    if (updated) report.exhaustedUpdates.push(chunkId);
  }

  for (const chunkId of plan.requeue) {
    const target = byId.get(chunkId);
    if (target === undefined) continue;

    if (target.runId !== null && deps.gateway !== undefined) {
      try {
        await deps.gateway.cancelRun(target.runId);
      } catch (error) {
        report.cancelFailures.push({
          chunkId,
          runId: target.runId,
          error: describeError(error),
        });
      }
    }

    const reason = requeueReason(target.chunk, at, staleMs);
    const moved = await deps.store.requeue(target, at, reason);
    if (!moved) {
      // Another tick (or a fresh claim) got there first. Exactly one event.
      report.lostRaces.push(chunkId);
      continue;
    }

    report.requeued.push({
      chunkId,
      attempts: target.chunk.attempts,
    });

    try {
      await deps.emit(chunkId);
    } catch (error) {
      // The chunk is PENDING with startedAt = now, so the next stale tick
      // re-detects it. Losing the event costs time, never work.
      report.emitFailures.push({ chunkId, error: describeError(error) });
    }
  }

  return report;
}

function requeueReason(
  chunk: ChunkRecord,
  now: number,
  staleMs: number,
): string {
  if (chunk.status === "FAILED") {
    return `retry after backoff (attempt ${chunk.attempts}/${chunk.maxAttempts})`;
  }
  const reference = chunk.startedAt ?? now;
  const minutes = Math.max(0, Math.floor((now - reference) / 60_000));
  const staleMinutes = Math.floor(staleMs / 60_000);
  return (
    `requeued after ${minutes} min without progress ` +
    `(stale after ${staleMinutes} min, attempt ${chunk.attempts}/${chunk.maxAttempts})`
  );
}
