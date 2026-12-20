/**
 * The local render queue service (T-027).
 *
 * This is the only place that joins the four things a render needs:
 *
 *   preflight -> enqueue (consume approval once) -> render -> upload -> complete
 *
 * Two rules shape the code:
 *
 *  - **Preflight comes first.** If the font, the tools, the disk or the source
 *    is wrong, the approval is not touched. A refused preflight returns the
 *    exact reason and the candidate stays `APPROVED`.
 *  - **The queue is sequential.** A process-local lock means a second request
 *    while a clip is rendering is refused with `QUEUE_BUSY`, not allowed to
 *    claim a second job and collide with FFmpeg.
 *
 * Every side effect is a port, so the ordering is testable without FFmpeg, S3
 * or a database.
 */

import { buildCaptionEvents } from "../lib/pipeline/caption-events.ts";
import { effectiveBounds } from "../lib/pipeline/review.ts";
import { evaluateRenderPreflight } from "../lib/pipeline/render-preflight.ts";
import type {
  RenderEnvironment,
  RenderPreflightCode,
  RenderSourceShape,
} from "../lib/pipeline/render-preflight.ts";
import type { QueueJob } from "../lib/pipeline/render-queue.ts";
import type { TimedWord } from "../lib/pipeline/types.ts";
import {
  QueueSourceError,
  drainQueue,
  runQueueOnce,
} from "./render-queue-runner.ts";
import type { QueueRunResult, QueueRunnerDeps } from "./render-queue-runner.ts";
import type { RenderQueueStore } from "./render-queue-store.ts";
import type { RenderClipInput, RenderOutcome } from "./render.ts";
import type { UploadClipInput, UploadClipResult } from "./render-upload.ts";
import { TranscriptUnavailableError } from "./transcript-words.ts";

export interface RenderCandidateRecord {
  id: string;
  sourceId: string;
  chunkId: string;
  status: string;
  startSec: number;
  endSec: number;
  userStartSec: number | null;
  userEndSec: number | null;
}

export interface RenderQueueServicePorts {
  store: RenderQueueStore;
  /** `userId` is omitted by the queue, which has no session. */
  loadCandidate(
    candidateId: string,
    userId?: string,
  ): Promise<RenderCandidateRecord | null>;
  loadSource(sourceId: string): Promise<RenderSourceShape | null>;
  loadWords(chunkId: string): Promise<readonly TimedWord[]>;
  /** A short-lived GET for the stored `source-original`. */
  presignSource(key: string): Promise<string>;
  render(input: RenderClipInput): Promise<RenderOutcome>;
  upload(input: UploadClipInput): Promise<UploadClipResult>;
  environment(): RenderEnvironment;
  /** Measured per job, because a render frees and consumes disk. */
  freeBytes(): number;
  now?: () => number;
  log?: (event: Record<string, unknown>) => void;
}

export type RenderServiceFailureCode =
  | RenderPreflightCode
  | "CANDIDATE_NOT_FOUND"
  | "NOT_APPROVED"
  | "ALREADY_CONSUMED"
  | "INVALID_BOUNDS"
  | "TRANSCRIPT_UNAVAILABLE"
  | "CAPTIONS_UNAVAILABLE"
  | "QUEUE_BUSY";

export type EnqueueRenderResult =
  | { ok: true; jobId: string; run: QueueRunResult }
  | { ok: false; code: RenderServiceFailureCode; message: string };

export type RunRenderQueueResult =
  | { ok: true; results: QueueRunResult[] }
  | {
      ok: false;
      code: RenderPreflightCode | "QUEUE_BUSY";
      message: string;
    };

export interface RenderQueueService {
  enqueue(input: {
    candidateId: string;
    userId: string;
  }): Promise<EnqueueRenderResult>;
  drain(max?: number, userId?: string): Promise<RunRenderQueueResult>;
}

const QUEUE_BUSY_MESSAGE =
  "A render is already running. The queue is sequential: wait for the current clip to finish, then run the queue again.";

const CLIP_WIDTH = 1080;
const CLIP_HEIGHT = 1920;

function failure(
  code: RenderServiceFailureCode,
  message: string,
): { ok: false; code: RenderServiceFailureCode; message: string } {
  return { ok: false, code, message };
}

function clipKey(job: QueueJob): string {
  return `clips/${job.sourceId}/${job.candidateId}/${job.id}.mp4`;
}

export function createRenderQueueService(
  ports: RenderQueueServicePorts,
): RenderQueueService {
  let busy = false;

  async function exclusive<T>(
    fn: () => Promise<T>,
  ): Promise<{ ran: true; value: T } | { ran: false }> {
    if (busy) return { ran: false };
    busy = true;
    try {
      return { ran: true, value: await fn() };
    } finally {
      busy = false;
    }
  }

  const runnerDeps: QueueRunnerDeps = {
    store: ports.store,
    source: {
      async resolve(job) {
        const source = await ports.loadSource(job.sourceId);
        if (source === null) {
          throw new QueueSourceError(
            "SOURCE_MISSING",
            `Source ${job.sourceId} no longer exists.`,
          );
        }
        if (
          source.kind !== "UPLOAD" ||
          source.storageMode !== "PERSISTED_UPLOAD"
        ) {
          throw new QueueSourceError(
            "UNSUPPORTED_SOURCE",
            "URL sources need yt-dlp section downloads, which are not approved yet (O-05). Upload the file instead.",
          );
        }
        if (source.originalKey === null || source.originalKey.trim() === "") {
          throw new QueueSourceError(
            "SOURCE_MISSING",
            "The stored source original is missing, so there is nothing to render.",
          );
        }
        return { sourcePath: await ports.presignSource(source.originalKey) };
      },
    },
    renderer: {
      async render(job, sourcePath) {
        const candidate = await ports.loadCandidate(job.candidateId);
        if (candidate === null) {
          throw new Error(`Candidate ${job.candidateId} no longer exists.`);
        }

        const words = await ports.loadWords(candidate.chunkId);
        const captions = buildCaptionEvents(words, job.startSec, job.endSec);
        if (captions.length === 0) {
          throw new Error(
            "No spoken words fall inside this clip, so burned captions cannot be produced.",
          );
        }

        const outcome = await ports.render({
          renderId: job.id,
          request: {
            sourceId: job.sourceId,
            candidateId: job.candidateId,
            startSec: job.startSec,
            endSec: job.endSec,
            width: CLIP_WIDTH,
            height: CLIP_HEIGHT,
            captions,
          },
          sourcePath,
        });

        return {
          outputPath: outcome.outputPath,
          durationSec: outcome.durationSec,
          width: outcome.width,
          height: outcome.height,
          bytes: outcome.bytes,
        };
      },
    },
    uploader: {
      async upload(job, outputPath, rendered) {
        const candidate = await ports.loadCandidate(job.candidateId);
        const uploaded = await ports.upload({
          renderId: job.id,
          filePath: outputPath,
          key: clipKey(job),
          sourceId: job.sourceId,
          chunkId: candidate?.chunkId ?? null,
          kind: "clip",
          contentType: "video/mp4",
        });
        return {
          outputKey: uploaded.key,
          durationSec: rendered.durationSec,
          width: rendered.width,
          height: rendered.height,
        };
      },
    },
    freeBytes: () => ports.freeBytes(),
    ...(ports.now === undefined ? {} : { now: ports.now }),
    ...(ports.log === undefined ? {} : { log: ports.log }),
  };

  return {
    async enqueue({ candidateId, userId }) {
      const outcome = await exclusive(
        async (): Promise<EnqueueRenderResult> => {
          const candidate = await ports.loadCandidate(candidateId, userId);
          if (candidate === null) {
            return failure(
              "CANDIDATE_NOT_FOUND",
              `Candidate ${candidateId} does not exist for this account.`,
            );
          }
          if (candidate.status === "RENDERED") {
            return failure(
              "ALREADY_CONSUMED",
              "This candidate's approval has already been consumed.",
            );
          }
          if (candidate.status !== "APPROVED") {
            return failure(
              "NOT_APPROVED",
              `Candidate is ${candidate.status}; only an approved candidate may be rendered.`,
            );
          }

          const source = await ports.loadSource(candidate.sourceId);
          if (source === null) {
            return failure(
              "SOURCE_ORIGINAL_MISSING",
              "The source no longer exists, so the clip cannot be rendered.",
            );
          }

          const bounds = effectiveBounds(candidate);
          let words: readonly TimedWord[];
          try {
            words = await ports.loadWords(candidate.chunkId);
          } catch (error) {
            if (error instanceof TranscriptUnavailableError) {
              return failure("TRANSCRIPT_UNAVAILABLE", error.message);
            }
            throw error;
          }

          if (
            buildCaptionEvents(words, bounds.startSec, bounds.endSec).length ===
            0
          ) {
            return failure(
              "CAPTIONS_UNAVAILABLE",
              "No spoken words fall inside this clip, so burned captions cannot be produced. Nudge the boundaries onto speech and approve again.",
            );
          }

          const verdict = evaluateRenderPreflight({
            environment: ports.environment(),
            source,
            phase: "enqueue",
          });
          if (!verdict.ok) {
            return failure(verdict.code, verdict.message);
          }

          const enqueued = await ports.store.enqueueApproved({
            candidateId,
            userId,
          });
          if (!enqueued.ok) {
            return failure(enqueued.code, enqueued.message);
          }

          const run = await runQueueOnce({ ...runnerDeps, userId });
          return { ok: true, jobId: enqueued.jobId, run };
        },
      );

      if (!outcome.ran) {
        return failure("QUEUE_BUSY", QUEUE_BUSY_MESSAGE);
      }
      return outcome.value;
    },

    async drain(max = 1, userId?: string) {
      const outcome = await exclusive(
        async (): Promise<RunRenderQueueResult> => {
          const verdict = evaluateRenderPreflight({
            environment: ports.environment(),
            phase: "drain",
          });
          if (!verdict.ok) {
            return {
              ok: false,
              code: verdict.code,
              message: verdict.message,
            };
          }
          const results = await drainQueue({ ...runnerDeps, userId }, max);
          return { ok: true, results };
        },
      );

      if (!outcome.ran) {
        return {
          ok: false,
          code: "QUEUE_BUSY",
          message: QUEUE_BUSY_MESSAGE,
        };
      }
      return outcome.value;
    },
  };
}
