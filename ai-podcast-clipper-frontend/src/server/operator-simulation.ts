/**
 * Deterministic end-to-end operator simulation (Workstream Q).
 *
 * Every other test proves one seam. This composes the seams the operator
 * actually walks, using the REAL decision modules and the REAL services:
 *
 *   layout → verified chunk → discovery (fake provider) → grounding/caps/ranking
 *   → dedupe → candidate rows → edit (approval invalidation) → approval
 *   → render-queue enqueue (once-only claim) → render port → upload port
 *   → playback URL → usage accounting → retry idempotency
 *
 * The only fakes are the boundaries that would need a database, B2, a model API
 * or an encoder: `render`, `upload`, `presign`, the in-memory queue store and
 * the playback query. In the CLI the `render` port is the real `renderClip` on a
 * locally synthesised fixture, so the composed flow does reach a real encoder;
 * in the test suite it is scripted to keep the suite fast.
 *
 * No database, no network, no credentials, no clock.
 */

import type { CandidateDraft } from "../lib/contracts.ts";
import { buildLayout } from "../lib/pipeline/layout.ts";
import {
  DEFAULT_STALE_MS,
  claimForScan,
  idempotencyKey,
  reconcile,
  retryDelayMs,
  withStage,
} from "../lib/pipeline/chunk-state.ts";
import type { ChunkRecord } from "../lib/pipeline/chunk-state.ts";
import { planChunkRetry } from "../lib/pipeline/chunk-retry.ts";
import { planDraftRetry } from "../lib/pipeline/draft-retry.ts";
import { planDrafting } from "../lib/pipeline/drafting.ts";
import type { DiscoveryClient, DiscoveryOutcome } from "../lib/pipeline/discovery.ts";
import {
  decideReview,
  effectiveBounds,
  planEdit,
} from "../lib/pipeline/review.ts";
import { toGlobalWords } from "../lib/pipeline/transcript.ts";
import type { ChunkTranscript } from "../lib/pipeline/transcript.ts";
import type { TimedWord } from "../lib/pipeline/types.ts";
import { recordUsage } from "../lib/pipeline/quota.ts";
import type { UsageLedger } from "../lib/pipeline/quota.ts";
import { geminiUsageRecord } from "./gemini-usage-store.ts";
import { createPlaybackService } from "./playback-service.ts";
import { createRenderQueueService } from "./render-queue-service.ts";
import type { RenderQueueStore } from "./render-queue-store.ts";
import type { QueueJob } from "../lib/pipeline/render-queue.ts";
import type { RenderCompletionProof } from "./render-job-store.ts";
import type { RenderClipInput, RenderOutcome } from "./render.ts";
import type { UploadClipInput, UploadClipResult } from "./render-upload.ts";
import type { PrismaClient } from "@prisma/client";

export const SIMULATION_SOURCE_ID = "source-simulation";
export const SIMULATION_CHUNK_ID = "chunk-simulation";
export const SIMULATION_USER_ID = "operator-simulation";

/** A 30 s candidate inside a 600 s chunk, so a fixture only needs 45 s. */
export const SIMULATION_CANDIDATE = { startSec: 10, endSec: 40 } as const;

/** Scripted provider answer; deterministic by construction. */
function scriptedCandidates(): CandidateDraft[] {
  const base = {
    category: "story",
    signals: {
      transcript: 0.7,
      audio: 0.6,
      visual: 0.5,
      chat: 0,
      modelConfidence: 0.8,
    },
    confidence: 0.8,
    evidence: { transcript: "they shipped it and it worked" },
  };
  return [
    {
      ...base,
      startSec: SIMULATION_CANDIDATE.startSec,
      endSec: SIMULATION_CANDIDATE.endSec,
      hook: "The moment it shipped",
      title: "We shipped it",
      description: "The launch story, told in one breath.",
    },
    {
      ...base,
      startSec: 120,
      endSec: 150,
      hook: "The part nobody expected",
      title: "The surprise",
      description: "A second, clearly separate moment.",
      signals: { ...base.signals, transcript: 0.6 },
      confidence: 0.6,
    },
  ];
}

/** A provider that never touches the network and reports tokens once. */
function scriptedProvider(onUsage: (usage: {
  model: string;
  chunkId: string;
  promptTokens: number;
  candidateTokens: number;
  totalTokens: number;
}) => void): DiscoveryClient {
  const model = "gemini-3-flash-preview";
  return {
    model,
    exhausted: false,
    retryAfterSec: null,
    async discover(): Promise<DiscoveryOutcome> {
      const candidates = scriptedCandidates();
      onUsage({
        model,
        chunkId: SIMULATION_CHUNK_ID,
        promptTokens: 1_000,
        candidateTokens: 150,
        totalTokens: 1_150,
      });
      return { chunkId: SIMULATION_CHUNK_ID, model, candidates, dropped: [] };
    },
  };
}

/**
 * Words spanning the whole chunk, dense enough that every window snaps and
 * every clip has captions. Chunk-relative, as the worker returns them.
 */
function simulatedTranscript(): ChunkTranscript {
  const words = [];
  for (let start = 0; start < 600; start += 0.5) {
    words.push({
      word: `w${Math.round(start * 2)}`,
      start,
      end: start + 0.45,
    });
  }
  return {
    chunkId: SIMULATION_CHUNK_ID,
    sourceId: SIMULATION_SOURCE_ID,
    startSec: 0,
    endSec: 600,
    words,
    model: "simulation",
  };
}

interface StoreCandidate {
  id: string;
  sourceId: string;
  chunkId: string;
  userId: string;
  status: string;
  startSec: number;
  endSec: number;
  userStartSec: number | null;
  userEndSec: number | null;
  title: string;
  description: string;
}

interface StoreJob {
  id: string;
  candidateId: string;
  status: string;
  attempts: number;
  startedAt: number | null;
  outputKey: string | null;
}

/**
 * In-memory queue store with the same conditional-claim rule as Postgres: an
 * approval is consumed exactly once, from `APPROVED`.
 */
function createSimulationStore(candidates: StoreCandidate[]) {
  const byId = new Map(candidates.map((row) => [row.id, row]));
  const jobs: StoreJob[] = [];
  let seq = 0;

  const asJob = (job: StoreJob): QueueJob => {
    const candidate = byId.get(job.candidateId);
    if (candidate === undefined) throw new Error("job without candidate");
    return {
      id: job.id,
      status: job.status as QueueJob["status"],
      attempts: job.attempts,
      createdAt: seq,
      startedAt: job.startedAt,
      candidateId: job.candidateId,
      sourceId: candidate.sourceId,
      startSec: candidate.userStartSec ?? candidate.startSec,
      endSec: candidate.userEndSec ?? candidate.endSec,
    };
  };

  const store: RenderQueueStore = {
    async enqueueApproved({ candidateId, userId }) {
      const candidate = byId.get(candidateId);
      if (candidate === undefined || candidate.userId !== userId) {
        return { ok: false, code: "CANDIDATE_NOT_FOUND", message: "missing" };
      }
      if (candidate.status === "RENDERED") {
        return { ok: false, code: "ALREADY_CONSUMED", message: "consumed" };
      }
      if (candidate.status !== "APPROVED") {
        return {
          ok: false,
          code: "NOT_APPROVED",
          message: `Candidate is ${candidate.status}.`,
        };
      }
      candidate.status = "RENDERED";
      const job: StoreJob = {
        id: `job-${(seq += 1)}`,
        candidateId,
        status: "QUEUED",
        attempts: 0,
        startedAt: null,
        outputKey: null,
      };
      jobs.push(job);
      const bounds = effectiveBounds(candidate);
      return {
        ok: true,
        jobId: job.id,
        candidateId,
        startSec: bounds.startSec,
        endSec: bounds.endSec,
      };
    },
    async list() {
      return jobs
        .filter((job) => job.status === "QUEUED" || job.status === "RENDERING")
        .map(asJob);
    },
    async recoverStale() {
      return 0;
    },
    async nextJob() {
      const job = jobs.find((entry) => entry.status === "QUEUED");
      return job === undefined ? null : asJob(job);
    },
    async begin(jobId, now) {
      const job = jobs.find((entry) => entry.id === jobId);
      if (job === undefined || job.status !== "QUEUED") return false;
      job.status = "RENDERING";
      job.attempts += 1;
      job.startedAt = now;
      return true;
    },
    async complete(jobId, proof: RenderCompletionProof) {
      const job = jobs.find((entry) => entry.id === jobId);
      if (job === undefined || job.status !== "RENDERING") return false;
      job.status = "DONE";
      job.outputKey = proof.outputKey;
      return true;
    },
    async fail(jobId) {
      const job = jobs.find((entry) => entry.id === jobId);
      if (job === undefined) return false;
      job.status = "FAILED";
      const candidate = byId.get(job.candidateId);
      if (candidate !== undefined && candidate.status === "RENDERED") {
        candidate.status = "RENDER_FAILED";
      }
      return true;
    },
  };

  /** The minimal Prisma surface `createPlaybackService` reads through. */
  const playbackDb = {
    candidate: {
      async findFirst(args: {
        where: { id: string; source: { userId: string } };
      }) {
        const candidate = byId.get(args.where.id);
        if (
          candidate === undefined ||
          candidate.userId !== args.where.source.userId
        ) {
          return null;
        }
        const done = jobs
          .filter(
            (job) => job.candidateId === candidate.id && job.status === "DONE",
          )
          .sort((a, b) => b.id.localeCompare(a.id));
        return {
          id: candidate.id,
          renderJobs: done.slice(0, 1).map((job) => ({
            outputKey: job.outputKey,
          })),
        };
      },
    },
  } as unknown as PrismaClient;

  return { store, playbackDb, candidates: byId, jobs };
}

export interface SimulationRenderPorts {
  /** The real `renderClip` in the CLI; scripted in the test suite. */
  render(input: RenderClipInput): Promise<RenderOutcome>;
  upload(input: UploadClipInput): Promise<UploadClipResult>;
  /**
   * Resolves the stored original for the renderer. In production this is a
   * short-lived GET; locally it is the path of the synthesised fixture, because
   * the encoder reads a file.
   */
  presignSource(key: string): Promise<string>;
  /** Signs the finished clip key for playback. */
  presignClip(key: string): Promise<string>;
}

export interface SimulationReport {
  layout: { sections: number; chunks: number; chunkEndSec: number };
  draft: {
    model: string;
    drafted: number;
    selected: number;
    written: number;
    note: string;
  };
  candidates: Array<{
    id: string;
    startSec: number;
    endSec: number;
    status: string;
  }>;
  review: {
    editingAnApprovedCandidate: string;
    noopEdit: string;
    approved: string;
  };
  render: {
    jobId: string;
    outcome: string;
    jobStatus: string;
    candidateStatus: string;
    window: { startSec: number; endSec: number } | null;
    captionEvents: number;
    width: number;
    height: number;
    durationSec: number;
    captionFont: RenderOutcome["captionFont"];
    outputKey: string | null;
  };
  playback: { ok: boolean; keyLeaked: boolean; url: string | null };
  usage: { requests: number; promptTokens: number; candidateTokens: number };
  idempotency: {
    secondDraftWrote: number;
    draftIsDeterministic: boolean;
    secondEnqueueOk: boolean;
    secondEnqueueCode: string | null;
    jobsCreated: number;
    /** New provider requests caused by the retry: one per attempt, never a
     * duplicate record of the first response. */
    retryProviderRequests: number;
  };
  /** Deterministic failure and recovery checks; no real job is harmed. */
  resilience: {
    workerFailureRecorded: boolean;
    workerRetryRequeued: boolean;
    retryBackoffRespected: boolean;
    staleClaimRecovered: boolean;
    exhaustedChunkReported: boolean;
    operatorChunkRetryPlanned: boolean;
    draftRetryPlanned: boolean;
    renderFailureRecorded: boolean;
    renderRetrySucceeded: boolean;
    uploadFailureRecorded: boolean;
    uploadFailureProducedNoOutput: boolean;
  };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`simulation failed: ${message}`);
}

export async function runOperatorSimulation(
  ports: SimulationRenderPorts,
  options: { now?: number } = {},
): Promise<SimulationReport> {
  const now = options.now ?? 1_763_000_000_000;
  const durationSec = 600;

  // 1. Layout, from the real module that production uses.
  const layout = buildLayout({ durationSec });
  assert(layout.chunks.length === 1, "a 600 s source is one chunk");
  const chunk = layout.chunks[0];
  assert(chunk !== undefined, "layout produced no chunk");

  const transcript = simulatedTranscript();
  const globalWords: TimedWord[] = toGlobalWords(transcript);

  // 2. Usage accounting through the same pure record the ledger uses.
  let ledger: UsageLedger = {
    provider: "gemini",
    requests: 0,
    tokensIn: 0,
    tokensOut: 0,
    gpuSeconds: 0,
    usdSpent: 0,
  };
  const provider = scriptedProvider((usage) => {
    const record = geminiUsageRecord(usage, now);
    ledger = recordUsage(ledger, {
      requests: record.requests,
      tokensIn: record.tokensIn,
      tokensOut: record.tokensOut,
      usdSpent: record.usdSpent,
    });
  });

  const draftInput = {
    chunk: {
      id: SIMULATION_CHUNK_ID,
      sourceId: SIMULATION_SOURCE_ID,
      index: 0,
      startSec: chunk.startSec,
      endSec: chunk.endSec,
      status: "COMPLETED",
      transcriptKey: "transcripts/simulation.json",
      transcriptHash: "hash-simulation",
      wordCount: transcript.words.length,
      observationsKey: null,
      verifiedAt: now,
    },
    source: {
      id: SIMULATION_SOURCE_ID,
      durationSec,
      brief: null,
      category: null,
      targetClips: 5,
      minClipSec: 20,
      maxClipSec: 45,
      maxPerChunk: 3,
      maxCandidates: 40,
    },
    transcript,
    observations: null,
    discovery: provider,
    existingOutsideChunks: 0,
  };

  const drafted = await planDrafting(draftInput);
  assert(drafted.ok, "drafting refused a verified chunk");
  const writes = drafted.plan.plan.accepted;
  assert(writes.length > 0, "drafting produced no candidate rows");
  // One provider response has now been billed exactly once.
  const firstDraftUsage: UsageLedger = { ...ledger };

  // 3. Persist those rows as PROPOSED (the store does this in Postgres).
  const rows: StoreCandidate[] = writes.map((row, index) => ({
    id: `candidate-${index + 1}`,
    sourceId: SIMULATION_SOURCE_ID,
    chunkId: row.chunkId,
    userId: SIMULATION_USER_ID,
    status: "PROPOSED",
    startSec: row.startSec,
    endSec: row.endSec,
    userStartSec: null,
    userEndSec: null,
    title: row.title,
    description: row.description,
  }));

  // 4. Review: an approved candidate's meaningful edit resets approval; a
  //    no-op edit preserves it. Both use the real planner.
  const first = rows[0];
  assert(first !== undefined, "no first candidate");
  const approved = decideReview(
    {
      id: first.id,
      status: first.status as "PROPOSED",
      startSec: first.startSec,
      endSec: first.endSec,
      userStartSec: null,
      userEndSec: null,
    },
    "approve",
    { durationSec, minClipSec: 20, maxClipSec: 45, words: globalWords },
  );
  assert(approved.status === "APPROVED", "approval did not produce APPROVED");
  first.status = "APPROVED";

  const edited = planEdit(
    {
      id: first.id,
      status: "APPROVED",
      title: first.title,
      description: first.description,
    },
    { title: `${first.title} (corrected)` },
  );
  assert(
    edited.status === "PROPOSED",
    "a meaningful edit must invalidate approval",
  );
  first.status = "PROPOSED";
  first.title = edited.title;

  const noop = planEdit(
    {
      id: first.id,
      status: "PROPOSED",
      title: first.title,
      description: first.description,
    },
    { title: first.title },
  );
  assert(noop.noop, "a no-op edit must be detected");
  assert(noop.status === "PROPOSED", "a no-op edit must keep the status");

  const reapproved = decideReview(
    {
      id: first.id,
      status: "APPROVED",
      startSec: first.startSec,
      endSec: first.endSec,
      userStartSec: null,
      userEndSec: null,
    },
    "approve",
    { durationSec, minClipSec: 20, maxClipSec: 45, words: globalWords },
  );
  assert(reapproved.status === "APPROVED", "re-approval failed");
  first.status = "APPROVED";

  // 5. Render, through the real queue service and a fake queue store.
  const memory = createSimulationStore(rows);
  // Captured in an object because the port is invoked from inside the queue
  // runner; control-flow narrowing does not follow assignments in closures.
  const captured: {
    outcome: RenderOutcome | null;
    request: RenderClipInput["request"] | null;
  } = { outcome: null, request: null };
  const serviceFor = (
    target: ReturnType<typeof createSimulationStore>,
    handlers: Pick<SimulationRenderPorts, "render" | "upload"> = ports,
  ) =>
    createRenderQueueService({
      store: target.store,
      async loadCandidate(candidateId: string) {
        const row = target.candidates.get(candidateId);
        if (row === undefined) return null;
        return {
          id: row.id,
          sourceId: row.sourceId,
          chunkId: row.chunkId,
          status: row.status,
          startSec: row.startSec,
          endSec: row.endSec,
          userStartSec: row.userStartSec,
          userEndSec: row.userEndSec,
        };
      },
      async loadSource() {
        return {
          kind: "UPLOAD",
          storageMode: "PERSISTED_UPLOAD",
          originalKey: "sources/simulation/original.mp4",
        };
      },
      async loadWords() {
        return globalWords;
      },
      // Wrapped rather than passed by reference: an unbound method reference
      // would lose the port object's `this`.
      presignSource: (key) => ports.presignSource(key),
      async render(input) {
        const outcome = await handlers.render(input);
        if (target === memory) {
          captured.request = input.request;
          captured.outcome = outcome;
        }
        return outcome;
      },
      upload: (input) => handlers.upload(input),
      environment: () => ({
        font: { ok: true },
        ffmpeg: { ok: true },
        ffprobe: { ok: true },
        freeBytes: 4 * 1024 ** 3,
      }),
      freeBytes: () => 4 * 1024 ** 3,
      now: () => now,
    });

  const service = serviceFor(memory);

  const enqueued = await service.enqueue({
    candidateId: first.id,
    userId: SIMULATION_USER_ID,
  });
  assert(enqueued.ok, `enqueue refused: ${enqueued.ok ? "" : enqueued.message}`);
  assert(
    enqueued.run.kind === "rendered",
    `the clip did not render: ${JSON.stringify(enqueued.run)}`,
  );

  const job = memory.jobs[0];
  assert(job !== undefined, "no render job was created");
  assert(job.status === "DONE", "the job did not complete");
  assert(captured.outcome !== null, "the render port was never called");
  assert(captured.request !== null, "the render request was not captured");

  // 6. Playback, through the real service.
  const signedKeys: string[] = [];
  const playback = createPlaybackService({
    db: memory.playbackDb,
    async presign(key) {
      signedKeys.push(key);
      return ports.presignClip(key);
    },
    expiresInSec: 900,
  });
  const play = await playback.getUrl({
    candidateId: first.id,
    userId: SIMULATION_USER_ID,
  });
  assert(play.ok, "the finished clip is not playable");
  const keyLeaked =
    play.ok && job.outputKey !== null && play.url.includes(job.outputKey);

  // 7. Idempotency: the same inputs draft the same rows, and an approval is
  //    consumed once.
  const secondDraft = await planDrafting(draftInput);
  assert(secondDraft.ok, "the second draft was refused");
  const draftIsDeterministic =
    JSON.stringify(secondDraft.plan.plan.accepted) === JSON.stringify(writes);

  const secondEnqueue = await service.enqueue({
    candidateId: first.id,
    userId: SIMULATION_USER_ID,
  });

  // 8. Failure and recovery scenarios, isolated from the happy path above.
  //    Worker and chunk scenarios use the real state machine; render and
  //    upload scenarios use the real queue service with a failing port.
  const failedChunk: ChunkRecord = {
    id: "chunk-simulation",
    status: "FAILED",
    attempts: 2,
    maxAttempts: 4,
    startedAt: now - 1_000,
    audioKey: null,
    transcriptKey: null,
    transcriptHash: null,
    wordCount: null,
    audioDurationSec: 600,
    expectedDurationSec: 600,
    verifiedAt: null,
  };
  const claimed = claimForScan(failedChunk, now);
  assert(claimed.ok, "a failed chunk with attempts left must be claimable");
  const workerFailed = withStage(claimed.chunk, "FAILED");
  const backoffAt = reconcile([workerFailed], now, DEFAULT_STALE_MS, {
    backoff: true,
  });
  const retryAt = reconcile(
    [workerFailed],
    now + retryDelayMs(workerFailed.attempts) + 1,
    DEFAULT_STALE_MS,
    { backoff: true },
  );
  const staleClaim: ChunkRecord = {
    ...failedChunk,
    status: "FETCHING",
    attempts: 1,
    startedAt: now - DEFAULT_STALE_MS - 1,
  };
  const staleReclaimed = claimForScan(staleClaim, now);
  const staleReconciled = reconcile([staleClaim], now);
  const exhaustedChunk: ChunkRecord = {
    ...failedChunk,
    status: "FAILED",
    attempts: 4,
  };
  const exhaustedReport = reconcile([exhaustedChunk], now);
  const chunkRetry = planChunkRetry([
    {
      id: exhaustedChunk.id,
      index: 0,
      status: exhaustedChunk.status,
      attempts: exhaustedChunk.attempts,
      maxAttempts: exhaustedChunk.maxAttempts,
    },
  ]);
  const draftRetry = planDraftRetry([
    {
      id: failedChunk.id,
      index: 0,
      status: "COMPLETED",
      verifiedAt: now,
      draftedAt: null,
    },
  ]);

  const scenarioRow = (
    suffix: string,
    startSec: number,
    endSec: number,
  ): StoreCandidate => ({
    ...first,
    id: `failure-${suffix}`,
    status: "APPROVED",
    startSec,
    endSec,
    userStartSec: null,
    userEndSec: null,
  });

  const scriptedSuccess = async (_input: RenderClipInput): Promise<RenderOutcome> => {
    if (captured.outcome === null) throw new Error("no render outcome to reuse");
    return captured.outcome;
  };
  const scriptedUpload = async (
    input: UploadClipInput,
  ): Promise<UploadClipResult> => ({
    key: input.key,
    bytes: captured.outcome?.bytes ?? 1,
    sha256: "simulation-sha256",
    artifactId: "artifact-simulation-scenario",
    cleanup: { dir: "C:/tmp/simulation", removed: true, reason: "removed" },
  });

  const renderStore = createSimulationStore([
    scenarioRow("render", 10, 40),
  ]);
  const renderService = serviceFor(renderStore, {
    render: async () => {
      throw new Error("simulated encoder failure");
    },
    upload: scriptedUpload,
  });
  const failedRender = await renderService.enqueue({
    candidateId: "failure-render",
    userId: SIMULATION_USER_ID,
  });
  const renderFailureRecorded =
    failedRender.ok &&
    failedRender.run.kind === "failed" &&
    renderStore.jobs[0]?.status === "FAILED" &&
    renderStore.candidates.get("failure-render")?.status === "RENDER_FAILED";

  const renderRetryRow = renderStore.candidates.get("failure-render");
  assert(renderRetryRow !== undefined, "render scenario candidate is missing");
  renderRetryRow.status = "APPROVED";
  const renderRetry = await serviceFor(renderStore, {
    render: scriptedSuccess,
    upload: scriptedUpload,
  }).enqueue({
    candidateId: "failure-render",
    userId: SIMULATION_USER_ID,
  });
  const renderRetrySucceeded =
    renderRetry.ok &&
    renderRetry.run.kind === "rendered" &&
    renderStore.jobs.length === 2 &&
    renderStore.jobs[1]?.status === "DONE" &&
    renderStore.candidates.get("failure-render")?.status === "RENDERED";

  const uploadStore = createSimulationStore([
    scenarioRow("upload", 120, 150),
  ]);
  const uploadService = serviceFor(uploadStore, {
    render: scriptedSuccess,
    upload: async () => {
      throw new Error("simulated artifact upload failure");
    },
  });
  const failedUpload = await uploadService.enqueue({
    candidateId: "failure-upload",
    userId: SIMULATION_USER_ID,
  });
  const uploadFailureRecorded =
    failedUpload.ok &&
    failedUpload.run.kind === "failed" &&
    uploadStore.jobs[0]?.status === "FAILED" &&
    uploadStore.candidates.get("failure-upload")?.status === "RENDER_FAILED";

  const resilience = {
    workerFailureRecorded: workerFailed.status === "FAILED",
    workerRetryRequeued: retryAt.requeue.includes(failedChunk.id),
    retryBackoffRespected: backoffAt.active.includes(failedChunk.id),
    staleClaimRecovered:
      staleReclaimed.ok && staleReconciled.requeue.includes(staleClaim.id),
    exhaustedChunkReported: exhaustedReport.exhausted.includes(
      exhaustedChunk.id,
    ),
    operatorChunkRetryPlanned:
      chunkRetry.ok && chunkRetry.chunkIds.includes(exhaustedChunk.id),
    draftRetryPlanned: draftRetry.ok && draftRetry.chunkIds.includes(failedChunk.id),
    renderFailureRecorded,
    renderRetrySucceeded,
    uploadFailureRecorded,
    uploadFailureProducedNoOutput:
      uploadStore.jobs[0]?.outputKey === null && uploadStore.jobs.length === 1,
  };
  for (const [name, passed] of Object.entries(resilience)) {
    assert(passed, `resilience scenario failed: ${name}`);
  }
  // A worker claim is keyed per attempt so a retry cannot reuse a prior key.
  assert(
    idempotencyKey(claimed.chunk) !== idempotencyKey(failedChunk),
    "worker claim keys must change per attempt",
  );

  return {
    layout: {
      sections: layout.sections.length,
      chunks: layout.chunks.length,
      chunkEndSec: chunk.endSec,
    },
    draft: {
      model: drafted.plan.model,
      drafted: drafted.plan.drafted,
      selected: drafted.plan.selection.selected.length,
      written: writes.length,
      note: drafted.plan.note,
    },
    candidates: rows.map((row) => ({
      id: row.id,
      startSec: row.startSec,
      endSec: row.endSec,
      status: row.status,
    })),
    review: {
      editingAnApprovedCandidate: edited.status,
      noopEdit: noop.noop ? "preserved" : "changed",
      approved: reapproved.status,
    },
    render: {
      jobId: job.id,
      outcome: enqueued.run.kind,
      jobStatus: job.status,
      candidateStatus: first.status,
      window:
        captured.request === null
          ? null
          : {
              startSec: captured.request.startSec,
              endSec: captured.request.endSec,
            },
      captionEvents: captured.request?.captions.length ?? 0,
      width: captured.outcome.width,
      height: captured.outcome.height,
      durationSec: captured.outcome.durationSec,
      captionFont: captured.outcome.captionFont,
      outputKey: job.outputKey,
    },
    playback: {
      ok: play.ok,
      keyLeaked,
      url: signedKeys.length > 0 ? "signed" : null,
    },
    usage: {
      requests: firstDraftUsage.requests,
      promptTokens: firstDraftUsage.tokensIn,
      candidateTokens: firstDraftUsage.tokensOut,
    },
    idempotency: {
      secondDraftWrote: secondDraft.plan.plan.accepted.length,
      draftIsDeterministic,
      secondEnqueueOk: secondEnqueue.ok,
      secondEnqueueCode: secondEnqueue.ok ? null : secondEnqueue.code,
      jobsCreated: memory.jobs.length,
      retryProviderRequests: ledger.requests - firstDraftUsage.requests,
    },
    resilience,
  };
}
