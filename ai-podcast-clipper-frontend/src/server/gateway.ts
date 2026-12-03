/**
 * The boundary to the Python worker.
 *
 * Every method is short-lived: dispatch returns a handle, the caller polls.
 * Nothing here is allowed to hold a request open for the length of a chunk —
 * that mistake is what produced the 408s in the existing Inngest function.
 */

import type {
  Health,
  ProbeRequest,
  RenderRequest,
  RunHandle,
  ScanChunkRequest,
  SourceMeta,
} from "../lib/contracts";

export interface WorkerGateway {
  /** Metadata only. Must not download media. */
  probe(request: ProbeRequest): Promise<SourceMeta>;

  /** Accepts work and returns immediately. A 202 means accepted, not done. */
  scanChunk(request: ScanChunkRequest, key: string): Promise<RunHandle>;

  /** Cheap status read, suitable for polling every few seconds. */
  getRun(runId: string): Promise<RunHandle>;

  /**
   * Read-only recovery lookup: the latest run the worker has for a chunk.
   * Returns null when the worker has never heard of it. Never starts work.
   */
  getRunByChunk(chunkId: string): Promise<RunHandle | null>;

  cancelRun(runId: string): Promise<void>;

  render(request: RenderRequest, key: string): Promise<RunHandle>;

  health(): Promise<Health>;
}

export class GatewayUnavailableError extends Error {
  constructor(detail: string) {
    super(`Worker gateway unavailable: ${detail}`);
    this.name = "GatewayUnavailableError";
  }
}

export class GatewayRejectedError extends Error {
  readonly status: number;

  constructor(status: number, detail: string) {
    super(`Worker rejected the request (${status}): ${detail}`);
    this.name = "GatewayRejectedError";
    this.status = status;
  }
}
