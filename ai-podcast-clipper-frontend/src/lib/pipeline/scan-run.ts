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
  RunState,
  ScanChunkRequest,
  ScanResult,
  ScanSourceLocator,
  SourceKind,
} from "../contracts.ts";
import { estimateChunkDispatch } from "./cost.ts";
import type { CostEstimate, GpuType } from "./cost.ts";
import { sourceOriginalKey } from "../sources/upload.ts";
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
  /** The section this chunk belongs to; used for approval scoping. */
  sectionId: string | null;
  startSec: number;
  endSec: number;
  /** What kind of source the chunk belongs to, for the worker locator. */
  sourceKind: SourceKind;
  /** Canonical URL for YOUTUBE/TWITCH; null for UPLOAD. */
  sourceUrl: string | null;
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

  /**
   * Undo a claim that never reached the worker: only when `id`, `attempts` and
   * a null `runId` still match, return the chunk to PENDING with its attempt
   * counter decremented. False means another attempt owns it now.
   */
  release(chunkId: string, attempts: number, now: number): Promise<boolean>;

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
  | { kind: "completed"; chunk: ChunkRecord; result: ScanResult }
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

  // The metrics are the ledger's input. A done result without usable usage is
  // not a success: recording zero would understate real spend.
  const metricProblems: string[] = [];
  if (!Number.isFinite(result.gpuSeconds) || result.gpuSeconds < 0) {
    metricProblems.push("gpuSeconds");
  }
  if (!Number.isFinite(result.computeSeconds) || result.computeSeconds < 0) {
    metricProblems.push("computeSeconds");
  }
  if (!Number.isFinite(result.realtimeFactor) || result.realtimeFactor <= 0) {
    metricProblems.push("realtimeFactor");
  }
  if (!Number.isFinite(result.audioDurationSec) || result.audioDurationSec <= 0) {
    metricProblems.push("resultAudioDuration");
  }
  if (result.modelId.trim() === "") metricProblems.push("modelId");
  if (result.gpu !== "L40S" && result.gpu !== "T4") metricProblems.push("gpu");
  if (metricProblems.length > 0) {
    return { kind: "incomplete", missing: metricProblems };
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
    observationsKey: artifacts.observationsKey ?? chunk.observationsKey ?? null,
    // A worker that did not verify its segment leaves this null, and
    // `canComplete` then refuses the chunk.
    verifiedAt: artifacts.verified ? now : null,
    audioBytes: artifacts.audioBytes ?? chunk.audioBytes ?? null,
    sceneCount: artifacts.sceneCount ?? chunk.sceneCount ?? null,
    rmsPeak: artifacts.rmsPeak ?? chunk.rmsPeak ?? null,
  };

  const check = completeChunk(merged, now);
  if (!check.ok) return { kind: "incomplete", missing: check.missing };
  return { kind: "completed", chunk: check.chunk, result };
}

/* ------------------------------------------------------------------ request */

/**
 * Turn a stored slice into the worker locator. The host allowlist lives here as
 * well as in the worker: a bad `Source.url` must be refused before it becomes
 * an outbound request.
 */
export function buildSourceLocator(slice: ScanSlice): ScanSourceLocator {
  if (slice.sourceKind === "UPLOAD") {
    return { kind: "UPLOAD", key: sourceOriginalKey(slice.sourceId) };
  }

  const url = slice.sourceUrl;
  if (url === null || url.trim() === "") {
    throw new Error(
      `source ${slice.sourceId} is ${slice.sourceKind} but has no canonical URL`,
    );
  }
  const parsed = new URL(url);
  const host = parsed.hostname.toLowerCase();
  const allowed =
    slice.sourceKind === "YOUTUBE"
      ? host === "youtube.com" ||
        host.endsWith(".youtube.com") ||
        host === "youtu.be"
      : host === "twitch.tv" || host.endsWith(".twitch.tv");
  if (!allowed) {
    throw new Error(
      `source ${slice.sourceId} has a ${slice.sourceKind} URL outside the allowlist: ${host}`,
    );
  }

  return { kind: slice.sourceKind, url };
}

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
    ...(claimed.slice.sectionId === null
      ? {}
      : { sectionId: claimed.slice.sectionId }),
    source: buildSourceLocator(claimed.slice),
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
  | "missing"
  | "not-ready"
  | "refused";

export interface ScanWorkflowReport {
  chunkId: string;
  sourceId?: string;
  outcome: ScanOutcomeCode;
  runId: string | null;
  polls: number;
  steps: StepRecord[];
  /** Step ids that overran the 30 s budget. Should always be empty. */
  slowSteps: string[];
  chunkStatus?: ChunkStatus;
  missing?: string[];
  error?: string;
  /** True when an existing worker run was reused instead of dispatching. */
  adopted?: boolean;
  /** Dollars written to the ledger for this run, when a gate is configured. */
  measuredUsd?: number;
}

/**
 * The two cost-gate operations the workflow needs, structurally typed so the
 * pure module does not import Prisma or env. `ModalDispatchGate` satisfies it.
 */
export interface DispatchGate {
  authorize(input: {
    sourceId: string;
    sectionId?: string | null;
    estimateUsd: number;
    gpuSeconds: number;
    /** Evidence path only: exact operation match. */
    operation?: string;
    /** Evidence path only: pin one approval row. */
    approvalId?: string;
  }): Promise<
    | { ok: true; approvalId: string; periodStart: number; remainingUsd: number }
    | { ok: false; reason: string; message: string }
  >;

  recordMeasured(input: {
    periodStart: number;
    gpuSeconds: number;
    gpu?: GpuType;
    /** The estimate `authorize` reserved; releasing it prevents double-counting. */
    reservedUsd?: number;
    /** Stable per worker run, so retries cannot record the same spend twice. */
    idempotencyKey?: string;
  }): Promise<{ usdSpent: number; duplicate?: boolean }>;
}

export interface DispatchEstimateOptions {
  realtimeFactor?: number;
  coldStartSec?: number;
  retries?: number;
  gpu?: GpuType;
}

export interface ScanWorkflowInput {
  chunkId: string;
  gateway: WorkerGateway;
  store: ChunkRunStore;
  step: StepRunner;
  now?: () => number;
  asr?: AsrEngine;
  approvalId?: string;
  /**
   * Evidence path only. When set, the cost gate matches this exact approval
   * operation instead of the normal "anything except evidence" lookup. Normal
   * dispatch leaves this unset, so it can never spend an evidence approval.
   */
  authorizationOperation?: string;
  /** Evidence path only: pin the exact approval row to consume. */
  authorizationApprovalId?: string;
  /**
   * Free readiness check, run before the claim. It must throw to refuse. The
   * production wiring passes `preflightWorker(gateway)`; tests can omit it.
   */
  preflight?: () => Promise<void>;
  /**
   * Cost gate. Required for `asr: "modal"`: the workflow refuses to dispatch
   * unauthorised GPU work. Local ASR may omit it.
   */
  gate?: DispatchGate;
  estimate?: DispatchEstimateOptions;
  maxPolls?: number;
  pollInterval?: string;
  /** Real-clock step budget; the business clock is `now`. */
  stepBudgetMs?: number;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

/** A run worth adopting instead of paying for a second dispatch. */
function isAdoptable(handle: RunHandle): boolean {
  return (
    handle.state === "queued" ||
    handle.state === "running" ||
    handle.state === "done"
  );
}

export async function runScanWorkflow(
  input: ScanWorkflowInput,
): Promise<ScanWorkflowReport> {
  const now = input.now ?? Date.now;
  const maxPolls = input.maxPolls ?? DEFAULT_MAX_POLLS;
  const pollInterval = input.pollInterval ?? DEFAULT_POLL_INTERVAL;
  const stepBudgetMs = input.stepBudgetMs ?? STEP_BUDGET_MS;
  const asr = input.asr ?? "modal";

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

  /* ------------------------------------------------------------- preflight */

  if (input.preflight !== undefined) {
    try {
      await stepRun("preflight", input.preflight);
    } catch (error) {
      // Nothing has been claimed, so there is no state to undo.
      return report("not-ready", { error: describeError(error) });
    }
  }

  if (asr === "modal" && input.gate === undefined) {
    return report("failed", {
      error:
        "modal ASR requires a dispatch gate; refusing to dispatch " +
        "unauthorised GPU work",
    });
  }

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
  const sourceId = claimed.slice.sourceId;

  /** Undo a claim that never reached the worker. */
  const releaseClaim = async (): Promise<boolean> =>
    stepRun("release-claim", () =>
      input.store.release(input.chunkId, attemptChunk.attempts, now()),
    );

  let request: ScanChunkRequest;
  try {
    request = buildScanRequest(claimed, {
      asr,
      ...(input.approvalId === undefined
        ? {}
        : { approvalId: input.approvalId }),
    });
  } catch (error) {
    // Safe: the worker has not been called, so the attempt is not consumed.
    const message = describeError(error);
    const released = await releaseClaim();
    if (!released) return report("superseded");
    return report("failed", { error: message, sourceId });
  }

  /* ------------------------------------------------------------ authorize */

  let authorization:
    | { ok: true; approvalId: string; periodStart: number; remainingUsd: number }
    | null = null;
  let estimate: CostEstimate | null = null;

  if (input.gate !== undefined) {
    const audioSec = claimed.slice.endSec - claimed.slice.startSec;
    estimate = estimateChunkDispatch({
      audioSec,
      ...(input.estimate ?? {}),
    });

    const decision = await stepRun("authorize", () =>
      input.gate!.authorize({
        sourceId,
        sectionId: claimed.slice.sectionId,
        estimateUsd: estimate!.usd,
        gpuSeconds: estimate!.gpuSeconds,
        ...(input.authorizationOperation === undefined
          ? {}
          : { operation: input.authorizationOperation }),
        ...(input.authorizationApprovalId === undefined
          ? {}
          : { approvalId: input.authorizationApprovalId }),
      }),
    );

    if (!decision.ok) {
      const released = await releaseClaim();
      if (!released) return report("superseded", { sourceId });
      return report("refused", {
        sourceId,
        error: `${decision.reason}: ${decision.message}`,
      });
    }
    authorization = decision;

    // The gate's approval is the one a human recorded and that this call just
    // consumed; it is more authoritative than an id copied from the event.
    request = { ...request, approvalId: decision.approvalId };
  }

  /* --------------------------------------------------------------- dispatch */

  // A previous attempt may already have accepted this chunk. Adopt it before
  // spending again; this is the recovery path for a lost response or a stale
  // claim, and it is read-only on the worker.
  const existing = await stepRun("lookup-run", async () => {
    try {
      return await input.gateway.getRunByChunk(input.chunkId);
    } catch {
      // A lookup failure must not block a fresh dispatch; the dispatch path
      // below has its own adoption fallback.
      return null;
    }
  });

  let handle: RunHandle;
  let adopted = false;

  if (existing !== null && isAdoptable(existing)) {
    handle = existing;
    adopted = true;
  } else {
    try {
      handle = await stepRun("dispatch", () =>
        input.gateway.scanChunk(request, runLabel),
      );
    } catch (error) {
      // The request may have been accepted before the response was lost. Ask
      // the worker by chunk id before deciding the dispatch failed.
      const recovered = await stepRun("adopt-after-dispatch-error", async () => {
        try {
          return await input.gateway.getRunByChunk(input.chunkId);
        } catch {
          return null;
        }
      });

      if (recovered === null) {
        const message = `dispatch failed: ${describeError(error)}`;
        await stepRun("record-dispatch-failure", () =>
          input.store.fail(input.chunkId, null, message, now()),
        );
        return report("failed", { sourceId, error: message });
      }

      handle = recovered;
      adopted = true;
    }
  }

  // Bind the run to this attempt. If the CAS loses, a newer attempt already
  // owns the chunk and this workflow must not touch it again.
  const owned = await stepRun("record-run", () =>
    input.store.setRun(input.chunkId, handle.runId, attemptChunk.attempts),
  );
  if (!owned) {
    return report("superseded", { runId: handle.runId, sourceId, adopted });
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
      return report("failed", {
        sourceId,
        runId: handle.runId,
        polls,
        error: message,
        adopted,
      });
    }

    if (isTerminalRun(current.state)) break;

    const transition = applyRunState(state, current, now());
    if (transition.kind === "ignored") {
      return report("superseded", { sourceId, runId: handle.runId, polls, adopted });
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
      return report("superseded", { sourceId, runId: handle.runId, polls, adopted });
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
    return report("failed", {
      sourceId,
      runId: handle.runId,
      polls,
      error: message,
      adopted,
    });
  }

  const transition = applyRunState(state, current, now());

  switch (transition.kind) {
    case "ignored":
      return report("superseded", { sourceId, runId: handle.runId, polls, adopted });

    case "completed": {
      // Record measured spend *before* the chunk is marked complete. If the
      // ledger write fails, the spend is real and unrecorded: fail loudly and
      // leave the chunk non-terminal rather than understate the cap.
      let measuredUsd: number | undefined;
      if (input.gate !== undefined) {
        if (transition.result.gpuSeconds <= 0) {
          const missing = ["gpuSeconds"];
          const message =
            "worker reported done with zero GPU seconds; refusing to " +
            "record a zero-cost dispatch";
          await stepRun("record-zero-usage", () =>
            input.store.fail(input.chunkId, handle.runId, message, now()),
          );
          return report("failed", {
            sourceId,
            runId: handle.runId,
            polls,
            missing,
            error: message,
            chunkStatus: "FAILED",
            adopted,
          });
        }
        if (authorization === null) {
          const message =
            "dispatch completed without an authorization record; the ledger " +
            "cannot be updated safely";
          await stepRun("record-missing-authorization", () =>
            input.store.fail(input.chunkId, handle.runId, message, now()),
          );
          return report("failed", {
            sourceId,
            runId: handle.runId,
            polls,
            error: message,
            chunkStatus: "FAILED",
            adopted,
          });
        }

        try {
          const measured = await stepRun("record-measured", () =>
            input.gate!.recordMeasured({
              periodStart: authorization.periodStart,
              gpuSeconds: transition.result.gpuSeconds,
              gpu: transition.result.gpu,
              reservedUsd: estimate!.usd,
              idempotencyKey: `modal-measured:${handle.runId}`,
            }),
          );
          measuredUsd = measured.usdSpent;
        } catch (error) {
          const message = `measured spend could not be recorded: ${describeError(error)}`;
          await stepRun("record-ledger-failure", () =>
            input.store.fail(input.chunkId, handle.runId, message, now()),
          );
          return report("failed", {
            sourceId,
            runId: handle.runId,
            polls,
            error: message,
            chunkStatus: "FAILED",
            adopted,
          });
        }
      }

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
          return report("superseded", {
            sourceId,
            runId: handle.runId,
            polls,
            adopted,
            ...(measuredUsd === undefined ? {} : { measuredUsd }),
          });
        }
        const missing = commit.missing;
        const message = `worker reported done but the result is incomplete: ${missing.join(", ")}`;
        await stepRun("record-incomplete", () =>
          input.store.fail(input.chunkId, handle.runId, message, now()),
        );
        return report("failed", {
          sourceId,
          runId: handle.runId,
          polls,
          missing,
          error: message,
          chunkStatus: "FAILED",
          adopted,
          ...(measuredUsd === undefined ? {} : { measuredUsd }),
        });
      }
      return report("completed", {
        sourceId,
        runId: handle.runId,
        polls,
        chunkStatus: "COMPLETED",
        adopted,
        ...(measuredUsd === undefined ? {} : { measuredUsd }),
      });
    }

    case "incomplete": {
      const message = `worker reported done but the result is incomplete: ${transition.missing.join(", ")}`;
      await stepRun("record-incomplete", () =>
        input.store.fail(input.chunkId, handle.runId, message, now()),
      );
      return report("failed", {
        sourceId,
        runId: handle.runId,
        polls,
        missing: transition.missing,
        error: message,
        chunkStatus: "FAILED",
        adopted,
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
        sourceId,
        runId: handle.runId,
        polls,
        error: transition.error,
        chunkStatus: "FAILED",
        adopted,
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
        sourceId,
        runId: handle.runId,
        polls,
        error: transition.error,
        chunkStatus: "SKIPPED",
        adopted,
      });
    }

    case "running":
      // Unreachable: the loop only exits on a terminal state. Kept exhaustive.
      return report("failed", {
        sourceId,
        runId: handle.runId,
        polls,
        error: "workflow ended while the run was still active",
        adopted,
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
  /**
   * Optional. `getRunByChunk` is used to tell a live run from an abandoned one;
   * `cancelRun` is only called once the run is known to be dead.
   */
  gateway?: Pick<WorkerGateway, "cancelRun"> &
    Partial<Pick<WorkerGateway, "getRunByChunk">>;
  /**
   * Enqueue the next attempt. `attempts` is the attempt number the next claim
   * will produce, so an event id can be derived from it. Must not be assumed to
   * succeed; a lost event is re-detected on the next tick.
   */
  emit: (chunkId: string, attempts: number) => Promise<void>;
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
  /**
   * Stale chunks whose worker run was still alive. They were re-enqueued for
   * polling but neither cancelled nor re-dispatched.
   */
  adopted: Array<{ chunkId: string; runId: string; state: RunState }>;
  cancelFailures: Array<{ chunkId: string; runId: string; error: string }>;
  /** By-chunk lookups that could not prove the run was dead. */
  lookupFailures: Array<{ chunkId: string; error: string }>;
  emitFailures: Array<{ chunkId: string; error: string }>;
}

export const DEFAULT_RECONCILE_LIMIT = 200;

/**
 * One reconciliation tick.
 *
 * Order matters:
 *
 *  1. Ask the worker whether the chunk's run is still alive. A live run is
 *     re-enqueued for polling, never cancelled: killing it would either waste
 *     the GPU time already spent or pay for the same chunk twice.
 *  2. Only when the run is known dead is it cancelled, before the chunk is made
 *     claimable, so two runs for the same chunk are not deliberately started.
 *  3. The requeue is a compare-and-set. Two ticks that see the same stale chunk
 *     produce exactly one requeue and one event.
 *
 * If the by-chunk lookup fails we cannot prove the run is dead, so we requeue
 * without cancelling. The workflow that picks it up does the same lookup before
 * dispatching, and a late result from the old run cannot be written because
 * `setRun`/`setStage`/`commitCompleted` are all keyed on the run id.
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
    adopted: [],
    cancelFailures: [],
    lookupFailures: [],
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

    const lookup = await lookupRun(deps, target);
    if (lookup.kind === "failed") {
      report.lookupFailures.push({ chunkId, error: lookup.error });
    }
    if (lookup.kind === "live") {
      // Adopt by re-enqueueing a poll. No cancel, no requeue, no second run.
      report.adopted.push({
        chunkId,
        runId: lookup.handle.runId,
        state: lookup.handle.state,
      });
      try {
        await deps.emit(chunkId, target.chunk.attempts + 1);
      } catch (error) {
        report.emitFailures.push({ chunkId, error: describeError(error) });
      }
      continue;
    }

    // Only cancel once the run is known dead or absent (the worker has no such
    // run). An unprovable run is left alone so a transient lookup failure cannot
    // kill live GPU work.
    if (
      target.runId !== null &&
      (lookup.kind === "dead" || lookup.kind === "absent") &&
      deps.gateway !== undefined
    ) {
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
      await deps.emit(chunkId, target.chunk.attempts + 1);
    } catch (error) {
      // The chunk is PENDING with startedAt = now, so the next stale tick
      // re-detects it. Losing the event costs time, never work.
      report.emitFailures.push({ chunkId, error: describeError(error) });
    }
  }

  return report;
}

type RunLookup =
  | { kind: "live"; handle: RunHandle }
  | { kind: "dead" }
  | { kind: "absent" }
  | { kind: "failed"; error: string };

/**
 * What does the worker think of this chunk's run?
 *
 * `absent` means the worker has never heard of the chunk, which is a safe
 * "dead" answer. `failed` means we asked and could not get an answer; callers
 * must not treat that as permission to kill anything.
 */
async function lookupRun(
  deps: ReconcileDeps,
  target: StoredChunk,
): Promise<RunLookup> {
  if (target.runId === null) return { kind: "dead" };
  if (deps.gateway?.getRunByChunk === undefined) return { kind: "dead" };

  try {
    const handle = await deps.gateway.getRunByChunk(target.chunk.id);
    if (handle === null) return { kind: "absent" };
    return isAdoptable(handle)
      ? { kind: "live", handle }
      : { kind: "dead" };
  } catch (error) {
    return { kind: "failed", error: describeError(error) };
  }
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
