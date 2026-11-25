/**
 * Where the Inngest functions get their worker client.
 *
 * There is no production client yet: T-016 owns the `spawn()` + poll HTTP
 * implementation. Until it lands, this factory either returns the deterministic
 * in-memory fake (explicitly requested with `WORKER_GATEWAY=fake`, for offline
 * development) or refuses loudly.
 *
 * It never falls back silently. A missing gateway must look like a missing
 * gateway, not like a chunk that keeps failing for no reason.
 */

import { env } from "~/env";

import { FakeGateway } from "./fake-gateway";
import { GatewayUnavailableError } from "./gateway";
import type { WorkerGateway } from "./gateway";

let cached: WorkerGateway | null = null;

export function resolveWorkerGateway(): WorkerGateway {
  if (cached !== null) return cached;

  if (env.WORKER_GATEWAY === "fake") {
    cached = new FakeGateway();
    return cached;
  }

  throw new GatewayUnavailableError(
    "no worker client is configured. The production client lands in T-016; " +
      "set WORKER_GATEWAY=fake only for offline development.",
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
