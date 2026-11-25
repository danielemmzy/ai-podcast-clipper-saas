/**
 * Where the Inngest functions get their worker client.
 *
 * Three explicit modes, and no fourth:
 *
 *  - `disabled` (default): refuse. A missing gateway must look like a missing
 *    gateway, not like a chunk that keeps failing for no reason.
 *  - `fake`: the deterministic in-memory gateway, for offline development and
 *    tests. Never talked to a real worker.
 *  - `http`: T-016's client, wrapped in T-017's readiness gate. It requires
 *    `WORKER_URL`; an absent or invalid URL is a configuration error, not a
 *    reason to fall back to the fake.
 *
 * The readiness wrapper is applied only in `http` mode. It costs one `/health`
 * GET per dispatch and prevents spending a chunk attempt on a worker that
 * cannot transcribe.
 */

import { env } from "~/env";

import { FakeGateway } from "./fake-gateway";
import { GatewayUnavailableError } from "./gateway";
import type { WorkerGateway } from "./gateway";
import { createHttpGateway } from "./http-gateway";
import { withReadiness } from "./readiness";

let cached: WorkerGateway | null = null;

export function resolveWorkerGateway(): WorkerGateway {
  if (cached !== null) return cached;

  if (env.WORKER_GATEWAY === "fake") {
    cached = new FakeGateway();
    return cached;
  }

  if (env.WORKER_GATEWAY === "http") {
    if (env.WORKER_URL === undefined || env.WORKER_URL.trim() === "") {
      throw new GatewayUnavailableError(
        "WORKER_GATEWAY=http requires WORKER_URL (the Modal web endpoint). " +
          "Set it, or use WORKER_GATEWAY=fake for offline development.",
      );
    }

    const client = createHttpGateway({
      baseUrl: env.WORKER_URL,
      ...(env.WORKER_TOKEN === undefined ? {} : { token: env.WORKER_TOKEN }),
    });

    cached = withReadiness(client);
    return cached;
  }

  throw new GatewayUnavailableError(
    "no worker client is configured. Set WORKER_GATEWAY=http with WORKER_URL, " +
      "or WORKER_GATEWAY=fake only for offline development.",
  );
}

/**
 * For callers where the gateway is optional — reconciliation cancels abandoned
 * runs when it can, but a missing gateway must not stop it requeueing work.
 */
export function tryResolveWorkerGateway(): WorkerGateway | null {
  try {
    return resolveWorkerGateway();
  } catch (error) {
    if (error instanceof GatewayUnavailableError) return null;
    throw error;
  }
}

/** Test seam: forget the memoised client. */
export function resetWorkerGatewayForTests(): void {
  cached = null;
}
