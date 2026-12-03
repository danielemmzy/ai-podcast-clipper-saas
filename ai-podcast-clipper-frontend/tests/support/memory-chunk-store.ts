/**
 * In-memory implementations of the two persistence ports, for tests.
 *
 * They are deliberately strict about the same things the Prisma adapter must
 * be strict about:
 *
 *   - every write is a compare-and-set against the snapshot the caller read
 *   - `claim` increments the attempt exactly once
 *   - `commitCompleted` refuses to write an incomplete chunk
 *   - terminal chunks are never moved
 *
 * Async methods yield once before touching state, so two overlapping calls
 * interleave the way two database transactions would. The read-modify-write
 * itself is synchronous, which is what makes the CAS atomic.
 */

import {
  DEFAULT_MAX_ATTEMPTS,
  EXHAUSTED_LAST_ERROR,
  canComplete,
  claimForScan,
  isTerminal,
} from "../../src/lib/pipeline/chunk-state.ts";
import type {
  ChunkRecord,
  ChunkStatus,
  ClaimFailure,
} from "../../src/lib/pipeline/chunk-state.ts";
import type {
  ChunkRunStore,
  ClaimScanResult,
  CommitResult,
  ReconcileStore,
  ScanSlice,
  StoredChunk,
} from "../../src/lib/pipeline/scan-run.ts";

export interface MemoryEntry {
  slice: ScanSlice;
  chunk: ChunkRecord;
  runId: string | null;
  lastError: string | null;
}

export interface MemorySeed {
  slice?: Partial<ScanSlice>;
  chunk?: Partial<ChunkRecord>;
  runId?: string | null;
  lastError?: string | null;
}

export interface MemoryWrite {
  op: string;
  chunkId: string;
  detail?: string;
}

export function memorySeed(seed: MemorySeed = {}): MemoryEntry {
  return {
    slice: {
      sourceId: "source-1",
      sectionId: "section-1",
      startSec: 0,
      endSec: 630,
      sourceKind: "UPLOAD",
      sourceUrl: null,
      ...seed.slice,
    },
    chunk: {
      id: "chunk-1",
      status: "PENDING",
      attempts: 0,
      maxAttempts: DEFAULT_MAX_ATTEMPTS,
      startedAt: null,
      audioKey: null,
      transcriptKey: null,
      transcriptHash: null,
      wordCount: null,
      observationsKey: null,
      audioDurationSec: null,
      expectedDurationSec: 630,
      verifiedAt: null,
      ...seed.chunk,
    },
    runId: seed.runId ?? null,
    lastError: seed.lastError ?? null,
  };
}

export class MemoryChunkStore implements ChunkRunStore, ReconcileStore {
  private readonly entries = new Map<string, MemoryEntry>();
  readonly writes: MemoryWrite[] = [];

  /** Await this inside `listNonTerminal` to force two ticks to overlap. */
  listGate: Promise<void> | undefined;

  constructor(seeds: MemorySeed[] = []) {
    for (const seed of seeds) this.seed(seed);
  }

  seed(seed: MemorySeed): MemoryEntry {
    const entry = memorySeed(seed);
    this.entries.set(entry.chunk.id, entry);
    return entry;
  }

  get(id: string): MemoryEntry | undefined {
    const entry = this.entries.get(id);
    return entry === undefined ? undefined : structuredClone(entry);
  }

  all(): MemoryEntry[] {
    return [...this.entries.values()].map((entry) => structuredClone(entry));
  }

  ops(op: string): MemoryWrite[] {
    return this.writes.filter((write) => write.op === op);
  }

  private log(op: string, chunkId: string, detail?: string): void {
    this.writes.push({ op, chunkId, ...(detail === undefined ? {} : { detail }) });
  }

  /* --------------------------------------------------------- ChunkRunStore */

  async claim(chunkId: string, now: number): Promise<ClaimScanResult> {
    await Promise.resolve();

    const entry = this.entries.get(chunkId);
    if (entry === undefined) return { ok: false, reason: "missing" };

    const decision = claimForScan(entry.chunk, now);
    if (!decision.ok) {
      const reason: ClaimFailure = decision.reason;
      return { ok: false, reason };
    }

    // One synchronous read-modify-write: the CAS cannot be interrupted.
    entry.chunk = decision.chunk;
    entry.runId = null;
    entry.lastError = null;
    this.log("claim", chunkId, `attempt ${decision.chunk.attempts}`);

    return {
      ok: true,
      claimed: {
        chunk: structuredClone(entry.chunk),
        slice: structuredClone(entry.slice),
        runId: entry.runId,
      },
    };
  }

  async release(
    chunkId: string,
    attempts: number,
    now: number,
  ): Promise<boolean> {
    await Promise.resolve();

    const entry = this.entries.get(chunkId);
    if (entry === undefined) return false;
    // Only an attempt that never recorded a run may be undone.
    if (entry.runId !== null) return false;
    if (entry.chunk.attempts !== attempts) return false;
    if (isTerminal(entry.chunk.status)) return false;

    entry.chunk = {
      ...entry.chunk,
      status: "PENDING",
      attempts: Math.max(0, attempts - 1),
      startedAt: null,
    };
    entry.lastError = null;
    this.log("release", chunkId, `attempt ${attempts}`);
    void now;
    return true;
  }

  async setRun(
    chunkId: string,
    runId: string,
    attempts: number,
  ): Promise<boolean> {    await Promise.resolve();

    const entry = this.entries.get(chunkId);
    if (entry === undefined) return false;
    if (entry.chunk.attempts !== attempts) return false;
    if (isTerminal(entry.chunk.status)) return false;

    entry.runId = runId;
    this.log("setRun", chunkId, runId);
    return true;
  }

  async setStage(
    chunkId: string,
    runId: string,
    stage: ChunkStatus,
    now: number,
  ): Promise<boolean> {
    await Promise.resolve();

    const entry = this.entries.get(chunkId);
    if (entry === undefined || entry.runId !== runId) return false;
    if (isTerminal(entry.chunk.status)) return false;

    entry.chunk = { ...entry.chunk, status: stage, verifiedAt: entry.chunk.verifiedAt };
    this.log("setStage", chunkId, stage);
    void now;
    return true;
  }

  async commitCompleted(
    chunkId: string,
    runId: string,
    completed: ChunkRecord,
    now: number,
  ): Promise<CommitResult> {
    await Promise.resolve();

    const entry = this.entries.get(chunkId);
    if (entry === undefined || entry.runId !== runId) {
      return { ok: false, reason: "superseded" };
    }
    if (isTerminal(entry.chunk.status)) {
      return { ok: false, reason: "superseded" };
    }
    if (completed.attempts !== entry.chunk.attempts) {
      return { ok: false, reason: "superseded" };
    }

    // The adapter repeats this check; the invariant must not depend on the
    // caller having run it.
    const check = canComplete(completed);
    if (!check.ok) {
      return { ok: false, reason: "incomplete", missing: check.missing };
    }

    entry.chunk = {
      ...completed,
      status: "COMPLETED",
      verifiedAt: completed.verifiedAt ?? now,
    };
    this.log("commitCompleted", chunkId);
    return { ok: true };
  }

  async fail(
    chunkId: string,
    runId: string | null,
    error: string,
    now: number,
  ): Promise<boolean> {
    await Promise.resolve();

    const entry = this.entries.get(chunkId);
    if (entry === undefined) return false;
    if (isTerminal(entry.chunk.status)) return false;
    if (runId !== null && entry.runId !== runId) return false;

    entry.chunk = { ...entry.chunk, status: "FAILED" };
    entry.lastError = error;
    this.log("fail", chunkId, error);
    void now;
    return true;
  }

  async skip(
    chunkId: string,
    runId: string | null,
    reason: string,
  ): Promise<boolean> {
    await Promise.resolve();

    const entry = this.entries.get(chunkId);
    if (entry === undefined) return false;
    if (isTerminal(entry.chunk.status)) return false;
    if (runId !== null && entry.runId !== runId) return false;

    entry.chunk = { ...entry.chunk, status: "SKIPPED" };
    entry.lastError = reason;
    this.log("skip", chunkId, reason);
    return true;
  }

  /* -------------------------------------------------------- ReconcileStore */

  async listNonTerminal(limit: number): Promise<StoredChunk[]> {
    if (this.listGate !== undefined) await this.listGate;

    return [...this.entries.values()]
      .filter((entry) => !isTerminal(entry.chunk.status))
      .sort((left, right) => {
        const a = left.chunk.startedAt ?? Number.MAX_SAFE_INTEGER;
        const b = right.chunk.startedAt ?? Number.MAX_SAFE_INTEGER;
        if (a !== b) return a - b;
        return left.chunk.id.localeCompare(right.chunk.id);
      })
      .slice(0, limit)
      .map((entry) => ({
        chunk: structuredClone(entry.chunk),
        runId: entry.runId,
        lastError: entry.lastError,
      }));
  }

  async requeue(
    target: StoredChunk,
    now: number,
    reason: string,
  ): Promise<boolean> {
    await Promise.resolve();

    const entry = this.entries.get(target.chunk.id);
    if (entry === undefined) return false;

    // Compare-and-set on exactly what the reconciler read.
    if (entry.chunk.status !== target.chunk.status) return false;
    if (entry.chunk.attempts !== target.chunk.attempts) return false;
    if (entry.chunk.startedAt !== target.chunk.startedAt) return false;

    entry.chunk = {
      ...entry.chunk,
      status: "PENDING",
      // Keeping a timestamp is what makes a lost event self-healing: the next
      // stale tick sees a PENDING chunk that *has* started, and requeues it.
      startedAt: now,
    };
    entry.runId = null;
    entry.lastError = reason;
    this.log("requeue", target.chunk.id, reason);
    return true;
  }

  async markExhausted(target: StoredChunk): Promise<boolean> {
    await Promise.resolve();

    const entry = this.entries.get(target.chunk.id);
    if (entry === undefined) return false;
    if (entry.chunk.status !== target.chunk.status) return false;
    if (entry.chunk.attempts !== target.chunk.attempts) return false;
    if (entry.lastError === EXHAUSTED_LAST_ERROR) return false;

    entry.chunk = { ...entry.chunk, status: "FAILED" };
    entry.lastError = EXHAUSTED_LAST_ERROR;
    this.log("markExhausted", target.chunk.id);
    return true;
  }
}
