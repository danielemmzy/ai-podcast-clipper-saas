/**
 * `scan/source.requested` — the producer.
 *
 * One event per source, one chunk event out. The whole production is a single
 * idempotent step: a retry re-upserts the same rows and re-emits the same first
 * unfinished chunk, and the claim compare-and-set makes the duplicate event
 * harmless. It never touches the ledger and never dispatches: cost lives in
 * `scan-chunk`.
 */

import { produceSource } from "~/lib/pipeline/producer";
import type { ProduceReport } from "~/lib/pipeline/producer";
import { db } from "~/server/db";
import { createPrismaProducerStore } from "~/server/producer-store";

import { inngest } from "./client";

interface ScanSourceEventData {
  sourceId?: unknown;
}

export const scanSource = inngest.createFunction(
  {
    id: "scan-source",
    retries: 2,
    concurrency: { limit: 1 },
  },
  { event: "scan/source.requested" },
  async ({ event, step }): Promise<ProduceReport> => {
    const data = event.data as ScanSourceEventData;
    if (typeof data.sourceId !== "string" || data.sourceId.length === 0) {
      // Retrying cannot fix a malformed payload.
      throw new Error(
        "scan/source.requested requires a non-empty data.sourceId",
      );
    }
    const sourceId = data.sourceId;

    return step.run("produce-source", async () => {
      const report = await produceSource(
        {
          store: createPrismaProducerStore(db),
          emit: async ({ chunkId, attempts }) => {
            await inngest.send({
              name: "scan/chunk.requested",
              data: { chunkId, attempts },
            });
          },
        },
        sourceId,
      );

      if (report.outcome === "missing") {
        throw new Error(report.error ?? `source ${sourceId} not found`);
      }
      return report;
    });
  },
);
