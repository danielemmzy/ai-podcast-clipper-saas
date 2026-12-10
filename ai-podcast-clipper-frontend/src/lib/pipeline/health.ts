/**
 * Operational health: what is running, and what can actually process a source.
 *
 * Two questions are easy to conflate and expensive to confuse:
 *
 *  - **Liveness** — the Next process answered. True by definition when this
 *    code runs; it says nothing about the rest of the system.
 *  - **Readiness** — could a submitted source make it to a downloadable clip
 *    right now? That needs the database, the bucket, the orchestrator and a
 *    worker whose *pipeline* reports ready.
 *
 * A 200 from the worker's HTTP health route is **not** readiness. The route is
 * served by a CPU container that answers from its own environment; the GPU
 * container is what transcribes. `evaluatePipelineReadiness` therefore reads the
 * body — `ready`, every stage flag, and whether those flags were measured or
 * declared — and refuses to call a worker ready on transport success alone.
 *
 * Pure: no clock, no network, no environment. `server/health-probe.ts` runs the
 * probes and this module turns their answers into a verdict, so the rules are
 * testable without a database or a bucket.
 */

import type { Health, PipelineStage } from "../contracts.ts";
import { PIPELINE_STAGES } from "../contracts.ts";

/** The dependencies a source submission depends on, in report order. */
export const HEALTH_CHECK_NAMES = [
  "database",
  "storage",
  "inngest",
  "worker",
  "pipeline",
] as const;

export type HealthCheckName = (typeof HEALTH_CHECK_NAMES)[number];

/**
 * `ok`          usable now
 * `degraded`    usable, but something about it needs attention
 * `down`        unusable; a submitted source cannot progress
 * `disabled`    deliberately switched off (e.g. WORKER_GATEWAY=disabled)
 * `unknown`     could not be determined — never treated as ok
 */
export type HealthCheckState =
  | "ok"
  | "degraded"
  | "down"
  | "disabled"
  | "unknown";

export interface HealthCheck {
  name: HealthCheckName;
  state: HealthCheckState;
  /** One credential-free sentence. */
  message: string;
  /** Measured round trip for this check, when there was one. */
  latencyMs?: number;
  /** Flat, non-secret facts: stage flags, counts, a mode name. */
  facts?: Record<string, string | number | boolean>;
}

/** `unhealthy` means at least one dependency is down. */
export type HealthStatus = "ok" | "degraded" | "unhealthy";

export interface HealthSummary {
  status: HealthStatus;
  /** True only when every dependency is `ok` right now. */
  ready: boolean;
  /** Names of the checks that keep `ready` false, in report order. */
  blockers: HealthCheckName[];
}

/** A check the endpoint always runs, so a missing one is a bug, not "fine". */
const ALL_CHECKS: readonly HealthCheckName[] = HEALTH_CHECK_NAMES;

/**
 * Fold the individual checks into one verdict.
 *
 * `ready` is deliberately strict: `degraded`, `disabled`, `unknown` and a
 * missing check all keep it false. An operator can still see `status: "ok"`
 * for a healthy-but-idle system, and the blockers say exactly what is missing.
 */
export function summariseHealth(
  checks: readonly HealthCheck[],
): HealthSummary {
  const byName = new Map<HealthCheckName, HealthCheck>();
  for (const check of checks) {
    byName.set(check.name, check);
  }

  const blockers: HealthCheckName[] = [];
  for (const name of ALL_CHECKS) {
    const check = byName.get(name);
    if (check === undefined || check.state !== "ok") blockers.push(name);
  }

  const anyDown = checks.some((check) => check.state === "down");
  const anyImperfect = checks.some((check) => check.state !== "ok");

  return {
    status: anyDown ? "unhealthy" : anyImperfect ? "degraded" : "ok",
    ready: blockers.length === 0,
    blockers,
  };
}

/* ------------------------------------------------------- GPU / pipeline gate */

export interface PipelineReadiness {
  ready: boolean;
  /** Why not, in the order the checks ran. Empty when ready. */
  reasons: string[];
  /**
   * `measured` — the GPU container reported its own stages.
   * `declared` — only the operator's WORKER_PIPELINE_READY attestation backs it.
   * `none`     — no worker health at all.
   */
  source: "measured" | "declared" | "none";
}

/**
 * Can a chunk actually be transcribed right now?
 *
 * Required, in order: a health body; `ready === true`; every pipeline stage
 * true; and either measured stages or an explicit operator attestation. A
 * missing stage counts as false — an older container must not be read as ready
 * because it omitted the field.
 */
export function evaluatePipelineReadiness(input: {
  health: Health | null;
  /** `WORKER_PIPELINE_READY=1` — an operator attestation, not a measurement. */
  attested: boolean;
}): PipelineReadiness {
  const { health, attested } = input;
  if (health === null) {
    return {
      ready: false,
      reasons: ["no worker health response"],
      source: "none",
    };
  }

  const reasons: string[] = [];
  if (health.ready !== true) {
    reasons.push("the worker reports ready=false");
  }

  const unreadyStages: PipelineStage[] = [];
  for (const stage of PIPELINE_STAGES) {
    if (health.pipeline?.[stage] !== true) unreadyStages.push(stage);
  }
  if (unreadyStages.length > 0) {
    reasons.push(`stages not ready: ${unreadyStages.join(", ")}`);
  }

  const measured = health.pipelineSource === "measured";
  if (!measured && !attested) {
    reasons.push(
      "the worker reports stages it has not measured and no operator attestation " +
        "is set (WORKER_PIPELINE_READY)",
    );
  }

  return {
    ready: reasons.length === 0,
    reasons,
    source: measured ? "measured" : attested ? "declared" : "none",
  };
}
