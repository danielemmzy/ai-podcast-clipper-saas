/**
 * `scan/chunk.requested` — one chunk, dispatched and polled.
 *
 * Everything durable lives in the database: the claim, the run id, the stage,
 * the artefacts. Inngest only supplies the waiting (`step.sleep`) and the
 * memoised step results. Kill the dev server mid-chunk and the reconcile cron
 * picks it up; nothing is lost except time.
 *
 * Concurrency is 1: the pipeline is explicitly sequential, one chunk at a time,
 * so a 10-minute section cannot turn into twelve parallel media downloads.
 */

import { runScanWorkflow } from "~/lib/pipeline/scan-run";
import type { StepRunner } from "~/lib/pipeline/scan-run";
import { db } from "~/server/db";
import { createPrismaChunkStore } from "~/server/chunk-store";
import { resolveWorkerGateway } from "~/server/gateway-factory";

import { inngest } from "./client";

interface ScanChunkEventData {
  chunkId?: unknown;
  approvalId?: unknown;
}

export const scanChunk = inngest.createFunction(
  {
    id: "scan-chunk",
    retries: 2,
    concurrency: { limit: 1 },
  },
  { event: "scan/chunk.requested" },
  async ({ event, step }) => {
    const data = event.data as ScanChunkEventData;

    if (typeof data.chunkId !== "string" || data.chunkId.length === 0) {
      // Retrying cannot fix a malformed payload.
      throw new Error("scan/chunk.requested requires a non-empty data.chunkId");
    }

    const approvalId =
      typeof data.approvalId === "string" && data.approvalId.length > 0
        ? data.approvalId
        : undefined;

    const steps: StepRunner = {
      // Inngest serialises step results as JSON, so its type is `Jsonify<T>`.
      // Every value this workflow returns from a step is plain JSON (ids,
      // numbers, chunk records), which makes the cast sound. Doing it once,
      // here, keeps the workflow itself strongly typed.
      run: async <T,>(id: string, fn: () => Promise<T>): Promise<T> => {
        const value = await step.run(id, fn);
        return value as unknown as T;
      },
      sleep: (id, duration) => step.sleep(id, duration),
    };

    return runScanWorkflow({
      chunkId: data.chunkId,
      gateway: resolveWorkerGateway(),
      store: createPrismaChunkStore(db),
      step: steps,
      now: () => Date.now(),
      // Analysis is remote-only: the laptop never runs ASR.
      asr: "modal",
      ...(approvalId === undefined ? {} : { approvalId }),
    });
  },
);
