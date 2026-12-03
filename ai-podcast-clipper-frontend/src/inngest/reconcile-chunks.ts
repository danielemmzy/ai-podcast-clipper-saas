/**
 * `reconcile-chunks` — the five-minute safety net.
 *
 * Postgres is the source of truth, so this cron is what makes "close the laptop
 * and continue tomorrow" work. It finds chunks that are non-terminal but have
 * been stuck past the stale window (or failed and waited out their backoff) and
 * re-enqueues them.
 *
 * Safety comes from compare-and-set, not from the cron being well behaved: two
 * ticks that run at the same moment will both see the stale chunk, and exactly
 * one will win the `requeue` update. The loser emits nothing.
 */

import { runReconcile } from "~/lib/pipeline/scan-run";
import { db } from "~/server/db";
import { createPrismaChunkStore } from "~/server/chunk-store";
import { tryResolveWorkerGateway } from "~/server/gateway-factory";

import { inngest } from "./client";

export const reconcileChunks = inngest.createFunction(
  {
    id: "reconcile-chunks",
    retries: 1,
    concurrency: { limit: 1 },
  },
  // Every five minutes; Inngest's crontab supports standard five-field syntax.
  { cron: "*/5 * * * *" },
  async () => {
    return runReconcile({
      store: createPrismaChunkStore(db),
      // Without a worker client we can still requeue; we just cannot prove the
      // run is dead, so nothing is cancelled and a live run is not killed by a
      // transient lookup failure. That is recorded, not silently ignored.
      gateway: tryResolveWorkerGateway() ?? undefined,
      now: () => Date.now(),
      // No event id on purpose. `requeue` is the compare-and-set that makes a
      // duplicate event harmless, while an id repeated across ticks could be
      // swallowed by Inngest's dedupe and strand a chunk that is still stuck.
      emit: async (chunkId, attempts) => {
        await inngest.send({
          name: "scan/chunk.requested",
          data: { chunkId, attempts },
        });
      },
    });
  },
);
