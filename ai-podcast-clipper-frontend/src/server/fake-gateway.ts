/**
 * In-memory stand-in for the Python worker.
 *
 * Used by Phase 0 tests and by UI work that must not touch Modal, Gemini or the
 * network. It models the two properties that actually matter:
 *
 *  1. idempotency — the same key returns the same run, never a second one
 *  2. asynchronous progress — a run is polled, not awaited in one request
 *
 * Deterministic by construction: no timers, no randomness, no I/O.
 */

import type {
  Health,
  ProbeRequest,
  RenderRequest,
  RunHandle,
  ScanChunkRequest,
  SourceMeta,
} from "../lib/contracts";
import type { WorkerGateway } from "./gateway";

export interface FakeGatewayOptions {
  /** Fail dispatch number N (1-based) with this message. */
  failOnDispatch?: Record<number, string>;
  /**
   * Accept dispatch number N (1-based), then throw as if the response were lost.
   * This is the ambiguous-dispatch case: the worker has the work, the caller
   * does not know it.
   */
  loseResponseOnDispatch?: Record<number, string>;
  /** Number of polls a successful run needs before it reports done. */
  pollsToFinish?: number;
  /** Reject probes for these kinds, to exercise the refusal path. */
  unsupportedKinds?: string[];
  diskFreeMb?: number;
}

interface RunEntry {
  handle: RunHandle;
  chunkId?: string;
  polls: number;
  pollsToFinish: number;
}

export class FakeGateway implements WorkerGateway {
  private readonly runs = new Map<string, RunEntry>();
  private readonly idempotency = new Map<string, string>();
  private readonly options: FakeGatewayOptions;
  private dispatchCount = 0;
  private runCounter = 0;

  constructor(options: FakeGatewayOptions = {}) {
    this.options = options;
  }

  /** Test-only introspection: how many dispatches were actually attempted. */
  get dispatchAttempts(): number {
    return this.dispatchCount;
  }

  async probe(request: ProbeRequest): Promise<SourceMeta> {
    if (this.options.unsupportedKinds?.includes(request.kind) === true) {
      throw new Error(`unsupported source kind: ${request.kind}`);
    }

    return {
      kind: request.kind,
      providerId: "fixture-0001",
      title: "Fixture source (synthetic)",
      durationSec: 90,
      width: 640,
      height: 360,
      fps: 30,
      sizeBytes: 4_000_000,
      isLive: false,
      isPrivate: false,
      requiresAuth: false,
      hasDrm: false,
    };
  }

  async scanChunk(
    request: ScanChunkRequest,
    key: string,
  ): Promise<RunHandle> {
    const replay = this.idempotency.get(key);
    if (replay !== undefined) {
      const existing = this.runs.get(replay);
      if (existing !== undefined) return { ...existing.handle };
    }

    this.dispatchCount += 1;
    this.runCounter += 1;
    const runId = `fake-run-${this.runCounter}`;
    const failure = this.options.failOnDispatch?.[this.dispatchCount];
    const lostResponse = this.options.loseResponseOnDispatch?.[this.dispatchCount];

    const handle: RunHandle = {
      runId,
      state: failure === undefined ? "running" : "failed",
      progress: 0,
      stage: failure === undefined ? "transcribing" : "dispatch",
      chunkId: request.chunkId,
      idempotencyKey: key,
      ...(failure === undefined ? {} : { error: failure }),
    };

    this.runs.set(runId, {
      handle,
      chunkId: request.chunkId,
      polls: 0,
      pollsToFinish: this.options.pollsToFinish ?? 2,
    });
    this.idempotency.set(key, runId);

    if (lostResponse !== undefined) {
      // The run exists and is pollable; only the reply was lost.
      throw new Error(lostResponse);
    }

    return { ...handle };
  }

  async getRun(runId: string): Promise<RunHandle> {
    const entry = this.runs.get(runId);
    if (entry === undefined) {
      return {
        runId,
        state: "failed",
        progress: 0,
        error: "unknown run",
      };
    }

    if (entry.handle.state === "running") {
      entry.polls += 1;
      if (entry.polls >= entry.pollsToFinish) {
        entry.handle = { ...entry.handle, state: "done", progress: 1 };
      } else {
        const progress = Math.min(
          0.95,
          entry.polls / entry.pollsToFinish,
        );
        entry.handle = { ...entry.handle, progress };
      }
    }

    return { ...entry.handle };
  }

  /**
   * Latest run for a chunk, newest first. Map insertion order is the run order,
   * so the last match is the newest. Null means the fake has never seen it.
   */
  async getRunByChunk(chunkId: string): Promise<RunHandle | null> {
    let latest: RunEntry | undefined;
    for (const entry of this.runs.values()) {
      if (entry.chunkId === chunkId) latest = entry;
    }
    return latest === undefined ? null : { ...latest.handle };
  }

  async cancelRun(runId: string): Promise<void> {
    const entry = this.runs.get(runId);
    if (entry === undefined) return;
    if (entry.handle.state === "running" || entry.handle.state === "queued") {
      entry.handle = { ...entry.handle, state: "cancelled" };
    }
  }

  async render(
    request: RenderRequest,
    key: string,
  ): Promise<RunHandle> {
    const replay = this.idempotency.get(key);
    if (replay !== undefined) {
      const existing = this.runs.get(replay);
      if (existing !== undefined) return { ...existing.handle };
    }

    this.runCounter += 1;
    const runId = `fake-render-${this.runCounter}`;
    const handle: RunHandle = {
      runId,
      state: "queued",
      progress: 0,
      stage: "render",
    };

    this.runs.set(runId, {
      handle,
      polls: 0,
      pollsToFinish: this.options.pollsToFinish ?? 2,
    });
    this.idempotency.set(key, runId);

    void request;
    return { ...handle };
  }

  async health(): Promise<Health> {
    // The fake is a skeleton: it can answer, but it cannot run a chunk. Reporting
    // `ready: false` keeps readiness tests honest instead of implying a pipeline.
    return {
      ffmpeg: true,
      ffprobe: true,
      ytdlp: false,
      fonts: true,
      diskFreeMb: this.options.diskFreeMb ?? 1_034,
      asrLocal: false,
      asrRemote: false,
      ready: false,
      pipeline: {
        media: false,
        asr: false,
        observations: false,
        upload: false,
      },
      pipelineSource: "declared",
    };
  }
}
