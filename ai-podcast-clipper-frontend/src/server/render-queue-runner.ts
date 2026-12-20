/**
 * Sequential render queue runner (T-027).
 *
 * The runner is the only place that touches the source, the renderer and
 * storage, and it does so in a fixed order: recover stale rows, pick the oldest
 * queued job, check disk, claim, resolve the source range, render, upload,
 * complete. A failure is recorded on the job and stops the drain — one broken
 * environment should not burn every remaining approval.
 *
 * Every side effect is a port, so the ordering, the pause and the resume path
 * are testable without FFmpeg, S3 or a database.
 */

import {
  planQueueStep,
  staleRenderingIds,
} from "../lib/pipeline/render-queue.ts";
import type { QueueJob } from "../lib/pipeline/render-queue.ts";
import type { RenderCompletionProof } from "./render-job-store.ts";
import { sanitizeStorageError } from "./storage-errors.ts";

export class QueueSourceError extends Error {
  readonly code: "UNSUPPORTED_SOURCE" | "SOURCE_MISSING" | "RANGE_FAILED";

  constructor(code: QueueSourceError["code"], message: string) {
    super(message);
    this.name = "QueueSourceError";
    this.code = code;
  }
}

export interface QueueRunnerStore {
  /** Recent jobs, newest or oldest; the planner sorts. */
  list(limit: number, userId?: string): Promise<QueueJob[]>;
  /** RENDERING -> QUEUED for rows that cannot still be alive. */
  recoverStale(ids: readonly string[], now: number): Promise<number>;
  nextJob(): Promise<QueueJob | null>;
  begin(jobId: string, now: number): Promise<boolean>;
  complete(
    jobId: string,
    proof: RenderCompletionProof,
    now: number,
  ): Promise<boolean>;
  fail(jobId: string, error: string, now: number): Promise<boolean>;
}

export interface QueueSource {
  /** A URL or local path FFmpeg can seek, never the whole source downloaded. */
  resolve(job: QueueJob): Promise<{ sourcePath: string }>;
}

export interface QueueRenderer {
  render(
    job: QueueJob,
    sourcePath: string,
  ): Promise<{
    outputPath: string;
    durationSec: number;
    width: number;
    height: number;
    bytes: number;
  }>;
}

export interface QueueUploader {
  upload(
    job: QueueJob,
    outputPath: string,
    /** The verified render facts, so the completion proof is not re-guessed. */
    rendered: {
      durationSec: number;
      width: number;
      height: number;
      bytes: number;
    },
  ): Promise<{
    outputKey: string;
    durationSec: number;
    width: number;
    height: number;
  }>;
}

export interface QueueRunnerDeps {
  store: QueueRunnerStore;
  /** When set, only jobs owned by this account are read or recovered. */
  userId?: string;
  source: QueueSource;
  renderer: QueueRenderer;
  uploader: QueueUploader;
  freeBytes: () => number;
  now?: () => number;
  log?: (event: Record<string, unknown>) => void;
}

export type QueueRunResult =
  | { kind: "idle" }
  | { kind: "paused"; code: "DISK"; message: string }
  | { kind: "rendered"; jobId: string }
  | { kind: "failed"; jobId: string; message: string }
  | { kind: "skipped"; jobId: string };

function describe(error: unknown): string {
  if (error instanceof QueueSourceError) {
    return `${error.code}: ${sanitizeStorageError(error)}`;
  }
  if (error instanceof Error) {
    return `${error.name}: ${sanitizeStorageError(error)}`;
  }
  return sanitizeStorageError(error);
}

/**
 * One step of the queue. Returns `idle` when there is nothing runnable, and
 * `paused` without touching a job when the disk is short.
 */
export async function runQueueOnce(
  deps: QueueRunnerDeps,
): Promise<QueueRunResult> {
  const now = deps.now?.() ?? Date.now();

  const jobs = await deps.store.list(100, deps.userId);
  const stale = staleRenderingIds(jobs, now);
  if (stale.length > 0) {
    await deps.store.recoverStale(stale, now);
    deps.log?.({ event: "queue.recovered", count: stale.length, ids: stale });
  }

  const step = planQueueStep({
    jobs: stale.length > 0 ? await deps.store.list(100, deps.userId) : jobs,
    freeBytes: deps.freeBytes(),
    now,
  });

  if (step.kind === "idle") return { kind: "idle" };
  if (step.kind === "pause") {
    deps.log?.({
      event: "queue.paused",
      code: step.code,
      message: step.message,
    });
    return { kind: "paused", code: step.code, message: step.message };
  }

  const job = step.job;
  const claimed = await deps.store.begin(job.id, now);
  if (!claimed) {
    // Another process won the claim; the next tick will see the new state.
    return { kind: "skipped", jobId: job.id };
  }

  try {
    const source = await deps.source.resolve(job);
    const rendered = await deps.renderer.render(job, source.sourcePath);
    const uploaded = await deps.uploader.upload(
      job,
      rendered.outputPath,
      rendered,
    );
    const completed = await deps.store.complete(job.id, uploaded, now);
    if (!completed) {
      return {
        kind: "failed",
        jobId: job.id,
        message:
          "The render finished but the job was no longer RENDERING; the output was not recorded as DONE.",
      };
    }
    deps.log?.({
      event: "queue.rendered",
      jobId: job.id,
      bytes: rendered.bytes,
    });
    return { kind: "rendered", jobId: job.id };
  } catch (error) {
    const message = describe(error);
    await deps.store.fail(job.id, message, now);
    deps.log?.({ event: "queue.failed", jobId: job.id, message });
    return { kind: "failed", jobId: job.id, message };
  }
}

/**
 * Drain up to `max` jobs. Stops on idle, a disk pause, or the first failure:
 * a broken toolchain should not consume every queued approval.
 */
export async function drainQueue(
  deps: QueueRunnerDeps,
  max = 10,
): Promise<QueueRunResult[]> {
  if (!Number.isInteger(max) || max < 1) {
    throw new RangeError(`max must be an integer >= 1, got ${max}`);
  }

  const results: QueueRunResult[] = [];
  for (let index = 0; index < max; index += 1) {
    const result = await runQueueOnce(deps);
    results.push(result);
    if (result.kind !== "rendered") break;
  }
  return results;
}
