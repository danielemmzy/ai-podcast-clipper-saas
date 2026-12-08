/**
 * One authenticated, read-only worker health check with a precise verdict.
 *
 * The gateway's `health()` already validates the response against
 * `HealthSchema`, but an operator needs more than a schema pass: they need to
 * know *which* stage is missing and whether the failure was configuration, the
 * network, the token, or the worker's own answer. This module turns every one
 * of those into a distinct outcome so the CLI report and the tests can assert
 * on them separately.
 *
 * It never dispatches. The only request it can make is `GET /v1/health`, which
 * starts no container work and costs nothing — the web function is a CPU
 * container that answers from its own environment.
 */

import type { Health, PipelineStage } from "../lib/contracts.ts";
import { PIPELINE_STAGES } from "../lib/contracts.ts";
import { assessReadiness } from "./readiness.ts";
import { GatewayRejectedError, GatewayUnavailableError } from "./gateway.ts";
import type { WorkerGateway } from "./gateway.ts";
import { redactSecrets } from "../lib/pipeline/worker-config.ts";

export type WorkerHealthOutcome =
  | "ok"
  | "not-ready"
  | "unauthenticated"
  | "forbidden"
  | "not-found"
  | "rate-limited"
  | "server-error"
  | "unreachable"
  | "timeout"
  | "malformed";

export interface WorkerHealthReport {
  outcome: WorkerHealthOutcome;
  /** Human-readable, credential-free summary. */
  message: string;
  /** Present for `ok` and `not-ready`. */
  health?: Health;
  /** Reasons the worker is not ready. Empty for `ok`. */
  reasons: string[];
  /** Stages reported true, in `PIPELINE_STAGES` order. */
  readyStages: PipelineStage[];
  /** Stages reported false or absent, in `PIPELINE_STAGES` order. */
  unreadyStages: PipelineStage[];
  /** HTTP status when the failure was a response, not a transport error. */
  status?: number;
}

export interface WorkerHealthOptions {
  /** Extra secrets to scrub from any message. The token is always scrubbed. */
  secrets?: readonly string[];
  /** Treat a cold model volume as not ready. Default false. */
  requireVolumeWarm?: boolean;
  /** Skip the pipeline/ready requirements. Default false: they are the point. */
  requirePipeline?: boolean;
}

function stageSets(health: Health): {
  ready: PipelineStage[];
  unready: PipelineStage[];
} {
  const pipeline = health.pipeline;
  const ready: PipelineStage[] = [];
  const unready: PipelineStage[] = [];
  for (const stage of PIPELINE_STAGES) {
    if (pipeline !== undefined && pipeline[stage] === true) ready.push(stage);
    else unready.push(stage);
  }
  return { ready, unready };
}

/**
 * Classify a thrown gateway error.
 *
 * `GatewayRejectedError` carries the worker's status, so 401/403/404 are read
 * from it rather than guessed from the message. 429 arrives as
 * `GatewayUnavailableError` because the client treats it as "not now".
 */
function classify(
  error: unknown,
): Pick<WorkerHealthReport, "outcome" | "status" | "message"> {
  if (error instanceof GatewayRejectedError) {
    if (error.status === 401) {
      return {
        outcome: "unauthenticated",
        status: 401,
        message: "the worker rejected the bearer token (401)",
      };
    }
    if (error.status === 403) {
      return {
        outcome: "forbidden",
        status: 403,
        message: "the worker refused this identity (403)",
      };
    }
    if (error.status === 404) {
      return {
        outcome: "not-found",
        status: 404,
        message: "no /v1/health route on this endpoint (404)",
      };
    }
    return {
      outcome: "server-error",
      status: error.status,
      message: `the worker refused the health request (${error.status})`,
    };
  }

  if (error instanceof GatewayUnavailableError) {
    const message = error.message;
    if (/rate limited/i.test(message)) {
      return {
        outcome: "rate-limited",
        message: "the worker rate-limited the health request (429)",
      };
    }
    if (/timed out/i.test(message)) {
      return { outcome: "timeout", message: "the health request timed out" };
    }
    if (/failed validation/i.test(message)) {
      return {
        outcome: "malformed",
        message: "the health response did not match the contract",
      };
    }
    if (/non-JSON|empty body/i.test(message)) {
      return {
        outcome: "malformed",
        message: "the health response was not the expected JSON document",
      };
    }
    if (/returned 5\d\d/.test(message)) {
      return {
        outcome: "server-error",
        message: "the worker answered with a server error",
      };
    }
    return {
      outcome: "unreachable",
      message: "the worker could not be reached",
    };
  }

  return {
    outcome: "unreachable",
    message:
      error instanceof Error
        ? `the health check failed: ${error.name}`
        : "the health check failed",
  };
}

/**
 * Ask `/v1/health` once and explain exactly what came back.
 *
 * A 200 with `ready: false` is `not-ready`, never `ok`: the whole reason this
 * check exists is that an available-but-unready worker silently wastes a chunk
 * attempt.
 */
export async function checkWorkerHealth(
  gateway: WorkerGateway,
  options: WorkerHealthOptions = {},
): Promise<WorkerHealthReport> {
  let health: Health;
  try {
    health = await gateway.health();
  } catch (error) {
    const classified = classify(error);
    return {
      ...classified,
      message: redactSecrets(classified.message, options.secrets ?? []),
      reasons: [],
      readyStages: [],
      unreadyStages: [...PIPELINE_STAGES],
    };
  }

  const verdict = assessReadiness(health, {
    requireVolumeWarm: options.requireVolumeWarm ?? false,
    requirePipeline: options.requirePipeline ?? true,
  });
  const stages = stageSets(health);

  return {
    outcome: verdict.ok ? "ok" : "not-ready",
    message: verdict.ok
      ? "the worker answered health and reports the chunk pipeline ready"
      : `the worker is available but not ready: ${verdict.reasons.join("; ")}`,
    health,
    reasons: verdict.reasons,
    readyStages: stages.ready,
    unreadyStages: stages.unready,
  };
}
