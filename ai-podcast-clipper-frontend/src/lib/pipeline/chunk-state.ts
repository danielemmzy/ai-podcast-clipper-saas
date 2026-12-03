/**
 * Chunk lifecycle as a pure state machine.
 *
 * The database stores these fields; this module decides what transitions are
 * legal. Keeping it pure means idempotency and crash-recovery can be tested
 * without a Postgres instance, a worker, or a GPU.
 *
 * Core rules:
 *  - a chunk is claimed with compare-and-set semantics, never blindly
 *  - a chunk cannot complete until every required artefact is present
 *  - a killed worker leaves a chunk reclaimable, not lost
 *  - replaying the same attempt returns the same idempotency key
 */

export type ChunkStatus =
  | "PENDING"
  | "FETCHING"
  | "TRANSCRIBING"
  | "ANALYSING"
  | "CANDIDATES"
  | "COMPLETED"
  | "FAILED"
  | "SKIPPED";

/**
 * Settled states: no further work will ever happen. FAILED is deliberately
 * excluded, because a failed chunk with attempts left is retryable.
 */
export const TERMINAL_STATUSES: readonly ChunkStatus[] = [
  "COMPLETED",
  "SKIPPED",
];

export interface ChunkRecord {
  id: string;
  status: ChunkStatus;
  attempts: number;
  maxAttempts: number;
  /** Epoch ms when the current attempt began. Null before the first claim. */
  startedAt: number | null;
  audioKey: string | null;
  transcriptKey: string | null;
  transcriptHash: string | null;
  wordCount: number | null;
  /** Points at the `ChunkObservations` JSON object, when the worker produced one. */
  observationsKey?: string | null;
  /** Duration measured by ffprobe on the downloaded segment. */
  audioDurationSec: number | null;
  /** Duration the chunk *should* have, from the layout. */
  expectedDurationSec: number;
  verifiedAt: number | null;
  /** Optional pass-through metadata; never required for completion. */
  audioBytes?: number | null;
  sceneCount?: number | null;
  rmsPeak?: number | null;
}

export type ClaimFailure = "terminal" | "busy" | "exhausted";

export type ClaimResult =
  | { ok: true; chunk: ChunkRecord }
  | { ok: false; reason: ClaimFailure };

export const DEFAULT_STALE_MS = 15 * 60 * 1_000;

/**
 * One initial attempt plus three retries. That is what makes the documented
 * 30 s → 120 s → 480 s backoff reachable: the delay is keyed on the attempt
 * that just failed, so attempts 1..3 wait and attempt 4 is the last one.
 */
export const DEFAULT_MAX_ATTEMPTS = 4;

/**
 * Stable marker written when a chunk runs out of attempts. It is a constant so
 * reconciliation can recognise "already reported" without a timestamp that
 * would rewrite the same row every five minutes.
 */
export const EXHAUSTED_LAST_ERROR =
  "attempts exhausted; reset attempts to retry this chunk";

export function isTerminal(status: ChunkStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

export function isFailed(status: ChunkStatus): boolean {
  return status === "FAILED";
}

export function isStuck(
  chunk: ChunkRecord,
  now: number,
  staleMs = DEFAULT_STALE_MS,
): boolean {
  if (isTerminal(chunk.status)) return false;
  if (chunk.startedAt === null) return false;
  return now - chunk.startedAt > staleMs;
}

/**
 * Compare-and-set claim. Callers must persist the returned record atomically
 * (a single UPDATE ... WHERE id = ? AND status = ?), which is what prevents two
 * workers from doing the same chunk twice.
 */
export function claimForScan(
  chunk: ChunkRecord,
  now: number,
  staleMs = DEFAULT_STALE_MS,
): ClaimResult {
  if (isTerminal(chunk.status)) {
    return { ok: false, reason: "terminal" };
  }
  if (chunk.attempts >= chunk.maxAttempts) {
    return { ok: false, reason: "exhausted" };
  }

  const claimable =
    chunk.status === "PENDING" ||
    chunk.status === "FAILED" ||
    isStuck(chunk, now, staleMs);
  if (!claimable) {
    return { ok: false, reason: "busy" };
  }

  return {
    ok: true,
    chunk: {
      ...chunk,
      status: "FETCHING",
      attempts: chunk.attempts + 1,
      startedAt: now,
    },
  };
}

/** Idempotency key for the worker dispatch of the current attempt. */
export function idempotencyKey(chunk: ChunkRecord): string {
  return `${chunk.id}:${chunk.attempts}`;
}

export function withStage(chunk: ChunkRecord, stage: ChunkStatus): ChunkRecord {
  if (isTerminal(chunk.status) && chunk.status !== "COMPLETED") {
    throw new Error(
      `cannot advance chunk ${chunk.id} from terminal status ${chunk.status}`,
    );
  }
  return { ...chunk, status: stage };
}

export interface CompletenessResult {
  ok: boolean;
  missing: string[];
}

/**
 * Every artefact the pipeline needs before a chunk may be called complete.
 * A missing transcript, an unverified duration, or an empty word count all
 * block completion — this is the rule that stops silently-half-processed
 * sections from showing as done.
 */
export function canComplete(
  chunk: ChunkRecord,
  toleranceSec = 2,
): CompletenessResult {
  const missing: string[] = [];

  if (chunk.audioKey === null || chunk.audioKey.length === 0) {
    missing.push("audio");
  }
  if (chunk.transcriptKey === null || chunk.transcriptKey.length === 0) {
    missing.push("transcript");
  }
  if (chunk.transcriptHash === null || chunk.transcriptHash.length === 0) {
    missing.push("transcriptHash");
  }
  if (chunk.wordCount === null || chunk.wordCount <= 0) {
    missing.push("wordCount");
  }
  if (chunk.verifiedAt === null) {
    missing.push("verification");
  }
  if (chunk.audioDurationSec === null) {
    missing.push("audioDuration");
  } else if (
    Math.abs(chunk.audioDurationSec - chunk.expectedDurationSec) > toleranceSec
  ) {
    missing.push("audioDurationMismatch");
  }

  return { ok: missing.length === 0, missing };
}

export type CompleteResult =
  | { ok: true; chunk: ChunkRecord }
  | { ok: false; missing: string[] };

export function completeChunk(chunk: ChunkRecord, now: number): CompleteResult {
  if (chunk.status === "COMPLETED") {
    // Replay of a completed commit must be a no-op, not a second completion.
    return { ok: true, chunk };
  }
  if (isTerminal(chunk.status)) {
    return { ok: false, missing: [`status:${chunk.status}`] };
  }
  if (isFailed(chunk.status)) {
    return { ok: false, missing: ["status:FAILED"] };
  }

  const check = canComplete(chunk);
  if (!check.ok) return { ok: false, missing: check.missing };

  return { ok: true, chunk: { ...chunk, status: "COMPLETED", startedAt: chunk.startedAt, verifiedAt: now } };
}

/**
 * 30 s, 2 min, 8 min — the delay before the next attempt, keyed on the attempt
 * that just failed. With `DEFAULT_MAX_ATTEMPTS = 4` all three delays are used.
 */
export function retryDelayMs(attempts: number): number {
  const safeAttempt = Math.max(1, Math.floor(attempts));
  return Math.min(15 * 60 * 1_000, 30_000 * 4 ** (safeAttempt - 1));
}

/**
 * Has a failed chunk waited out its backoff? Non-failed chunks are always
 * "ready" — the caller only asks this after classifying a chunk as retryable.
 */
export function retryReady(chunk: ChunkRecord, now: number): boolean {
  if (chunk.status !== "FAILED") return true;
  if (chunk.startedAt === null) return true;
  return now - chunk.startedAt >= retryDelayMs(chunk.attempts);
}

export interface ReconcileOptions {
  /**
   * Enforce the per-attempt backoff before a FAILED chunk is requeued. Chunks
   * still inside their delay are reported as `active` — an attempt is already
   * scheduled, it is just not the reconciler's turn yet.
   */
  backoff?: boolean;
}

export interface ReconcileResult {
  /** Stuck chunks that may be claimed again. */
  requeue: string[];
  /** Stuck chunks with no attempts left; report, do not discard. */
  exhausted: string[];
  /** Chunks with an active attempt; leave alone. */
  active: string[];
}

/**
 * Called by the reconcile cron after an app restart, crash or sleep. Postgres is
 * the source of truth, so this is what makes "close the laptop and continue
 * tomorrow" actually work.
 */
export function reconcile(
  chunks: readonly ChunkRecord[],
  now: number,
  staleMs = DEFAULT_STALE_MS,
  options: ReconcileOptions = {},
): ReconcileResult {
  const requeue: string[] = [];
  const exhausted: string[] = [];
  const active: string[] = [];

  for (const chunk of chunks) {
    if (isTerminal(chunk.status)) continue;

    // A failed chunk is not "stuck" — it is waiting for its next attempt.
    if (isFailed(chunk.status)) {
      if (chunk.attempts >= chunk.maxAttempts) {
        exhausted.push(chunk.id);
      } else if (options.backoff === true && !retryReady(chunk, now)) {
        active.push(chunk.id);
      } else {
        requeue.push(chunk.id);
      }
      continue;
    }

    // Never started: the normal scheduler owns it, the reconciler should not.
    if (chunk.startedAt === null) continue;

    if (!isStuck(chunk, now, staleMs)) {
      active.push(chunk.id);
      continue;
    }

    if (chunk.attempts >= chunk.maxAttempts) {
      exhausted.push(chunk.id);
    } else {
      requeue.push(chunk.id);
    }
  }

  return { requeue, exhausted, active };
}
