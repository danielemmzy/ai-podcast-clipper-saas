/**
 * The local render queue (T-027), decided without spawning anything.
 *
 * The queue is deliberately boring: one clip at a time, oldest first, and a
 * disk check before the source range is touched. Two behaviours are explicit
 * because they are the ones that lose work when they are implicit:
 *
 *  - **A stale RENDERING row is not success.** If the process died mid-render,
 *    the row is put back in the queue on the next start; the clip is re-rendered
 *    from scratch rather than trusted.
 *  - **A disk-short queue pauses, it does not skip.** The job stays QUEUED and
 *    the operator gets the exact shortfall, so resuming is just running again.
 *
 * Pure: jobs and free bytes come in, a decision comes out. The runner owns the
 * side effects.
 */

import { preflightDisk } from "./disk.ts";
import type { DiskVerdict } from "./disk.ts";

export type QueueJobStatus = "QUEUED" | "RENDERING" | "DONE" | "FAILED";

export interface QueueJob {
  id: string;
  status: QueueJobStatus;
  attempts: number;
  /** Epoch milliseconds; the queue is oldest-first. */
  createdAt: number;
  startedAt: number | null;
  candidateId: string;
  sourceId: string;
  startSec: number;
  endSec: number;
}

/**
 * A failed render needs a new approval, so the queue does not retry it: `fail`
 * moves the row to FAILED and the candidate to RENDER_FAILED. A row that is
 * QUEUED is therefore always runnable, including one recovered after a crash —
 * that is the resume path, and refusing it because `attempts` is already 1
 * would strand the clip forever.
 */

/** A render that has been "running" longer than this is assumed dead. */
export const STALE_RENDER_MS = 15 * 60_000;

export interface QueueStepInput {
  jobs: readonly QueueJob[];
  freeBytes: number;
  now: number;
}

export type QueueStep =
  | { kind: "idle" }
  | { kind: "pause"; code: "DISK"; verdict: DiskVerdict; message: string }
  | { kind: "render"; job: QueueJob };

function byOldest(a: QueueJob, b: QueueJob): number {
  return a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}

/** Oldest QUEUED job, or null. A QUEUED row is always runnable (see above). */
export function nextQueued(jobs: readonly QueueJob[]): QueueJob | null {
  const queued = jobs
    .filter((job) => job.status === "QUEUED" && job.endSec > job.startSec)
    .sort(byOldest);
  return queued[0] ?? null;
}

/** RENDERING rows that cannot still be alive; they are requeued on startup. */
export function staleRenderingIds(
  jobs: readonly QueueJob[],
  now: number,
  staleMs = STALE_RENDER_MS,
): string[] {
  if (!Number.isFinite(now)) {
    throw new RangeError(`now must be finite, got ${now}`);
  }
  if (!Number.isFinite(staleMs) || staleMs < 0) {
    throw new RangeError(`staleMs must be finite and >= 0, got ${staleMs}`);
  }
  return jobs
    .filter(
      (job) =>
        job.status === "RENDERING" &&
        (job.startedAt === null || now - job.startedAt >= staleMs),
    )
    .map((job) => job.id)
    .sort();
}

/**
 * One queue step. Disk is checked before a job is claimed, so a short disk
 * never leaves a RENDERING row that has to be recovered.
 */
export function planQueueStep(input: QueueStepInput): QueueStep {
  const job = nextQueued(input.jobs);
  if (job === null) return { kind: "idle" };

  const verdict = preflightDisk({
    stage: "render",
    freeBytes: input.freeBytes,
  });
  if (!verdict.ok) {
    return {
      kind: "pause",
      code: "DISK",
      verdict,
      message:
        `${verdict.message} The queue is paused; the job stays queued and ` +
        `resumes when there is room.`,
    };
  }

  return { kind: "render", job };
}

export interface QueueSummary {
  queued: number;
  rendering: number;
  done: number;
  failed: number;
  /** True when at least one QUEUED job can be started. */
  runnable: boolean;
}

export function queueSummary(jobs: readonly QueueJob[]): QueueSummary {
  const count = (status: QueueJobStatus): number =>
    jobs.filter((job) => job.status === status).length;
  return {
    queued: count("QUEUED"),
    rendering: count("RENDERING"),
    done: count("DONE"),
    failed: count("FAILED"),
    runnable: nextQueued(jobs) !== null,
  };
}
