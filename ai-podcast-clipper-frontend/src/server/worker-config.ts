/**
 * The application's view of the worker configuration.
 *
 * `resolveWorkerConfig` owns the rules; this file only decides where the values
 * come from. Next code reads them through the validated `env` object. Scripts
 * pass `process.env` after their own file loading, so both paths run the same
 * rules over the same inputs — which is the whole point of the split.
 */

import { env } from "~/env";

import {
  resolveWorkerConfig,
  type WorkerConfig,
  type WorkerConfigProblem,
  type WorkerConfigResult,
  type WorkerEnvInput,
} from "../lib/pipeline/worker-config";

export { redactSecrets, workerHost } from "../lib/pipeline/worker-config";
export { workerEnvFromProcess } from "../lib/pipeline/worker-config";
export type {
  WorkerConfig,
  WorkerConfigCode,
  WorkerConfigProblem,
} from "../lib/pipeline/worker-config";

/** Inside the application, the validated env object is the only source. */
export function workerEnvFromApp(): WorkerEnvInput {
  return {
    WORKER_GATEWAY: env.WORKER_GATEWAY,
    WORKER_URL: env.WORKER_URL,
    WORKER_TOKEN: env.WORKER_TOKEN,
    NODE_ENV: env.NODE_ENV,
  };
}

export class WorkerConfigError extends Error {
  readonly problem: WorkerConfigProblem;

  constructor(problem: WorkerConfigProblem) {
    super(
      `worker configuration is invalid (${problem.code}): ${problem.message}`,
    );
    this.name = "WorkerConfigError";
    this.problem = problem;
  }
}

/** Resolve, or throw a typed error. Callers that report must not guess. */
export function requireWorkerConfig(
  input: WorkerEnvInput = workerEnvFromApp(),
): WorkerConfig {
  const result: WorkerConfigResult = resolveWorkerConfig(input);
  if (!result.ok) throw new WorkerConfigError(result.problem);
  return result.config;
}
