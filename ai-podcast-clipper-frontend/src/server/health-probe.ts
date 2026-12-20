/**
 * Run the operational health probes once, with timeouts and redaction.
 *
 * Every dependency is injected, so this file never reads the environment and a
 * test never needs Neon, B2 or a Modal endpoint. The route owns the wiring.
 *
 * Three rules:
 *
 *  - **Bounded.** A dependency that hangs must not hang the health endpoint, so
 *    every probe races a deadline and a timeout is reported as `down`, never as
 *    `ok` by default.
 *  - **Credential-free.** Messages are passed through `redactText`, which strips
 *    query strings, bearer tokens, connection URLs and long blobs. A health page
 *    is exactly the kind of place a presigned URL gets pasted by accident.
 *  - **Honest about the GPU.** Reachability of the HTTP worker is one check;
 *    whether its pipeline can transcribe is another, and only the reported stage
 *    flags can say so (`evaluatePipelineReadiness`).
 */

import type { Health } from "../lib/contracts.ts";
import {
  evaluatePipelineReadiness,
  summariseHealth,
} from "../lib/pipeline/health.ts";
import type {
  HealthCheck,
  HealthCheckName,
  HealthSummary,
  PipelineReadiness,
} from "../lib/pipeline/health.ts";
import { redactText } from "../lib/pipeline/log.ts";

export interface HealthProbeDeps {
  /** Resolves when the database answered; throws otherwise. */
  pingDatabase: () => Promise<unknown>;
  /** Resolves when the bucket answered (a HEAD, no object read); throws otherwise. */
  headStorage: () => Promise<unknown>;
  /**
   * The worker gateway, or `null` when WORKER_GATEWAY=disabled. `health()` must
   * throw when the endpoint is unreachable.
   */
  worker: {
    /** `host[:port]` only — never a full URL, never a token. */
    host: string;
    health: () => Promise<Health>;
  } | null;
  /** Where Inngest events are sent, or why they cannot be. */
  inngest: {
    configured: boolean;
    /** `dev`, `cloud` or `unset`. */
    mode: "dev" | "cloud" | "unset";
    /** Exact missing variable names, shown to signed-in operators only. */
    missingVariables?: string[];
  };
  /** `WORKER_PIPELINE_READY=1`: the operator's attestation, not a measurement. */
  attested: boolean;
  now?: () => number;
  timeoutMs?: {
    database?: number;
    storage?: number;
    worker?: number;
  };
}

export interface HealthReport {
  checkedAt: string;
  durationMs: number;
  checks: HealthCheck[];
  summary: HealthSummary;
  pipeline: PipelineReadiness;
}

/**
 * Neon suspends compute on an idle branch, so the first query after a quiet
 * period pays for the resume; a five second deadline reported a perfectly
 * healthy database as down. These are the delays a *cold* dependency may take,
 * not a target latency, and the checks run in parallel so the endpoint's own
 * latency is the slowest one rather than their sum.
 */
const DEFAULT_TIMEOUT_MS = {
  database: 15_000,
  storage: 8_000,
  worker: 10_000,
} as const;

class ProbeTimeoutError extends Error {
  readonly label: string;

  constructor(label: string, ms: number) {
    super(`${label} did not answer within ${ms} ms`);
    this.name = "ProbeTimeoutError";
    this.label = label;
  }
}

/** One credential-free, bounded line for an error. */
function describeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const redacted = redactText(raw).replace(/\s+/g, " ").trim();
  if (redacted === "") return "failed without a message";
  return redacted.length > 240 ? `${redacted.slice(0, 237)}...` : redacted;
}

async function withTimeout<T>(
  work: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProbeTimeoutError(label, ms)), ms);
    // Do not keep the process alive for a probe.
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      (timer as { unref: () => void }).unref();
    }
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function timedCheck(
  name: HealthCheckName,
  now: () => number,
  run: () => Promise<HealthCheck>,
): Promise<HealthCheck> {
  const started = now();
  const check = await run();
  const elapsed = now() - started;
  return { ...check, latencyMs: Math.max(0, Math.round(elapsed)) };
}

export async function probeHealth(
  deps: HealthProbeDeps,
): Promise<HealthReport> {
  const now = deps.now ?? (() => Date.now());
  const started = now();
  const timeouts = { ...DEFAULT_TIMEOUT_MS, ...deps.timeoutMs };

  // Run the three network probes at once: they are independent, and a cold
  // database must not add its resume time to the worker's cold start.
  const [database, storage] = await Promise.all([
    timedCheck("database", now, async () => {
      try {
        await withTimeout(
          deps.pingDatabase(),
          timeouts.database,
          "database probe",
        );
        return { name: "database", state: "ok", message: "query answered" };
      } catch (error) {
        return {
          name: "database" as const,
          state: "down" as const,
          message: `database unreachable: ${describeError(error)}`,
        };
      }
    }),
    timedCheck("storage", now, async () => {
      try {
        await withTimeout(deps.headStorage(), timeouts.storage, "storage probe");
        return { name: "storage", state: "ok", message: "bucket answered" };
      } catch (error) {
        return {
          name: "storage" as const,
          state: "down" as const,
          message: `object storage unreachable: ${describeError(error)}`,
        };
      }
    }),
  ]);

  const checks: HealthCheck[] = [database, storage];

  const missingInngest = deps.inngest.missingVariables ?? [];
  checks.push({
    name: "inngest",
    state: deps.inngest.configured ? "ok" : "degraded",
    message: deps.inngest.configured
      ? `events are sent to the ${deps.inngest.mode} Inngest runtime`
      : missingInngest.length > 0
        ? `Inngest is not configured: missing ${missingInngest.join(", ")}; ` +
          "new events cannot be enqueued; existing runs are unaffected"
        : "no Inngest event key and no dev server, so new events cannot be " +
          "enqueued; existing runs are unaffected",
    facts: { mode: deps.inngest.mode },
  });

  let health: Health | null = null;
  if (deps.worker === null) {
    checks.push({
      name: "worker",
      state: "disabled",
      message:
        "WORKER_GATEWAY is disabled, so no chunk can be dispatched on this " +
        "install",
    });
  } else {
    checks.push(
      await timedCheck("worker", now, async () => {
        try {
          health = await withTimeout(
            deps.worker!.health(),
            timeouts.worker,
            "worker health",
          );
          return {
            name: "worker",
            state: "ok",
            message: `HTTP worker answered at ${deps.worker!.host}`,
            facts: { host: deps.worker!.host },
          };
        } catch (error) {
          return {
            name: "worker",
            state: "down",
            message: `worker unreachable: ${describeError(error)}`,
            facts: { host: deps.worker!.host },
          };
        }
      }),
    );
  }

  const pipeline = evaluatePipelineReadiness({
    health,
    attested: deps.attested,
  });

  checks.push({
    name: "pipeline",
    state: pipeline.ready ? "ok" : health === null ? "down" : "degraded",
    message: pipeline.ready
      ? `every chunk stage reported ready (${pipeline.source})`
      : pipeline.reasons.length > 0
        ? `cannot process a chunk: ${pipeline.reasons.join("; ")}`
        : "cannot process a chunk yet",
    facts: { source: pipeline.source },
  });

  return {
    checkedAt: new Date(now()).toISOString(),
    durationMs: Math.max(0, Math.round(now() - started)),
    checks,
    summary: summariseHealth(checks),
    pipeline,
  };
}
