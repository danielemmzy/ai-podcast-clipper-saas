/**
 * Pre-dispatch readiness (T-017).
 *
 * A worker that is up but cannot transcribe is worse than one that is down: the
 * chunk is claimed, a run is recorded, and fifteen minutes later it fails for a
 * reason nobody looked at. `withReadiness` asks `/v1/health` before every
 * dispatch and refuses when the answer is no.
 *
 * Health is a read-only GET. Nothing here can start a container, warm a cache
 * or spend money — the point is to find out, for free, that spending would be
 * wasted.
 */

import type { Health, PipelineStage } from "../lib/contracts.ts";
import { PIPELINE_STAGES } from "../lib/contracts.ts";
import { MiB } from "../lib/pipeline/disk.ts";
import { preflightDisk } from "../lib/pipeline/disk.ts";
import { GatewayUnavailableError } from "./gateway.ts";
import type { WorkerGateway } from "./gateway.ts";

export interface ReadinessOptions {
  /** Treat a cold model volume as "not ready". Default false: cold is slow, not broken. */
  requireVolumeWarm?: boolean;
  /** Enforce the remote disk budget. Default true. */
  requireDisk?: boolean;
  /** Require buildId and modelId so a stale image cannot serve silently. Default true. */
  requireIdentity?: boolean;
  /**
   * Require every chunk stage to be ready. Default true. A service that answers
   * health but cannot fetch, transcribe, observe or upload is not ready — it
   * would claim a chunk and fail after spending time.
   */
  requirePipeline?: boolean;
}

export interface ReadinessVerdict {
  ok: boolean;
  reasons: string[];
}

export class WorkerNotReadyError extends GatewayUnavailableError {
  readonly reasons: string[];

  constructor(reasons: string[]) {
    super(`worker is not ready: ${reasons.join("; ")}`);
    this.name = "WorkerNotReadyError";
    this.reasons = reasons;
  }
}

export function assessReadiness(
  health: Health,
  options: ReadinessOptions = {},
): ReadinessVerdict {
  const requireDisk = options.requireDisk ?? true;
  const requireIdentity = options.requireIdentity ?? true;
  const requireVolumeWarm = options.requireVolumeWarm ?? false;
  const requirePipeline = options.requirePipeline ?? true;
  const reasons: string[] = [];

  if (!health.ffmpeg) reasons.push("ffmpeg is missing");
  if (!health.ffprobe) reasons.push("ffprobe is missing");
  if (!health.asrRemote) reasons.push("remote ASR is not available");
  for (const problem of health.configProblems ?? []) {
    reasons.push(`worker configuration is missing ${problem}`);
  }

  if (requirePipeline) {
    if (health.ready !== true) {
      reasons.push("the worker does not report the chunk pipeline as ready");
    }

    const pipeline = health.pipeline;
    if (pipeline === undefined) {
      reasons.push("pipeline readiness is missing from /v1/health");
    } else {
      const unready = PIPELINE_STAGES.filter(
        (stage: PipelineStage) => pipeline[stage] !== true,
      );
      if (unready.length > 0) {
        reasons.push(`pipeline stages are not ready: ${unready.join(", ")}`);
      }
    }
  }

  if (requireIdentity) {
    if (health.buildId === undefined) reasons.push("buildId is missing from /v1/health");
    if (health.modelId === undefined) reasons.push("modelId is missing from /v1/health");
  }

  if (requireVolumeWarm && health.volumeWarm !== true) {
    reasons.push("the model volume is cold");
  }

  if (requireDisk) {
    // The worker's own disk, not the laptop's: `scope: "remote"` enforces it.
    const verdict = preflightDisk({
      stage: "analysis",
      freeBytes: health.diskFreeMb * MiB,
      scope: "remote",
    });
    if (!verdict.ok) reasons.push(verdict.message);
  }

  return { ok: reasons.length === 0, reasons };
}

/**
 * Wraps a gateway so `scanChunk` is gated on health. Every other method is
 * passed straight through — polling and cancelling must keep working even when
 * the worker has gone unready, otherwise cleanup would depend on the thing being
 * cleaned up.
 */
export function withReadiness(  gateway: WorkerGateway,
  options: ReadinessOptions = {},
): WorkerGateway {
  return {
    probe: (request) => gateway.probe(request),
    render: (request, key) => gateway.render(request, key),
    getRun: (runId) => gateway.getRun(runId),
    getRunByChunk: (chunkId) => gateway.getRunByChunk(chunkId),
    cancelRun: (runId) => gateway.cancelRun(runId),
    health: () => gateway.health(),
    async scanChunk(request, key) {
      const health = await gateway.health();
      const verdict = assessReadiness(health, options);
      if (!verdict.ok) throw new WorkerNotReadyError(verdict.reasons);
      return gateway.scanChunk(request, key);
    },
  };
}

/**
 * The same check as `withReadiness`, exposed as a function the workflow can call
 * **before** it claims a chunk. A refusal there changes no chunk state and burns
 * no attempt; the wrapper stays on `scanChunk` as defence in depth.
 */
export function preflightWorker(
  gateway: WorkerGateway,
  options: ReadinessOptions = {},
): () => Promise<void> {
  return async () => {
    const health = await gateway.health();
    const verdict = assessReadiness(health, options);
    if (!verdict.ok) throw new WorkerNotReadyError(verdict.reasons);
  };
}
