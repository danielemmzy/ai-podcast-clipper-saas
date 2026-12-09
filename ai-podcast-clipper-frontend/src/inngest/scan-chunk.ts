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
 *
 * The cost gate is wired here, not inside the workflow, so the pure module keeps
 * no Prisma or env dependency. `MODAL_CREDIT_PERIOD_START` being unset is not a
 * default: the gate pauses and every dispatch is refused, which is the correct
 * answer until O-01 supplies a verified period.
 */

import { env } from "~/env";
import { advanceSource } from "~/lib/pipeline/producer";
import { runScanWorkflow } from "~/lib/pipeline/scan-run";
import type { StepRunner } from "~/lib/pipeline/scan-run";
import { db } from "~/server/db";
import { createPrismaChunkStore } from "~/server/chunk-store";
import {
  createChatEvidenceService,
  createS3ChatEvidenceObjects,
} from "~/server/chat-evidence";
import { log } from "~/server/log";
import { s3Bucket, s3Client } from "~/server/s3";
import { createProductionSourceRegistry } from "~/server/source-registry";
import { resolveWorkerGateway } from "~/server/gateway-factory";
import { createModalDispatchGate } from "~/server/modal-gate";
import {
  createPrismaBudgetLock,
  createPrismaConfirmationStore,
  createPrismaModalLedgerStore,
} from "~/server/modal-store";
import { createPrismaProducerStore } from "~/server/producer-store";
import { preflightWorker } from "~/server/readiness";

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
    const chunkId = data.chunkId;

    const approvalId =
      typeof data.approvalId === "string" && data.approvalId.length > 0
        ? data.approvalId
        : undefined;

    const steps: StepRunner = {
      // Inngest serialises step results as JSON, so its type is `Jsonify<T>`.
      // Every value this workflow returns from a step is plain JSON (ids,
      // numbers, chunk records), which makes the cast sound. Doing it once,
      // here, keeps the workflow itself strongly typed.
      run: async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
        const value = await step.run(id, fn);
        return value as unknown as T;
      },
      sleep: (id, duration) => step.sleep(id, duration),
    };

    const gateway = resolveWorkerGateway();
    const store = createPrismaChunkStore(db);

    const report = await runScanWorkflow({
      chunkId,
      gateway,
      store,
      step: steps,
      now: () => Date.now(),
      // Analysis is remote-only: the laptop never runs ASR.
      asr: "modal",
      // Free check before any money is reserved or any attempt is burned.
      preflight: preflightWorker(gateway),
      gate: createModalDispatchGate({
        ledger: createPrismaModalLedgerStore(db),
        confirmations: createPrismaConfirmationStore(db),
        capUsd: env.MODAL_MONTHLY_CAP_USD,
        dashboardRemainingUsd: env.MODAL_DASHBOARD_REMAINING_USD,
        protectedReserveUsd: env.MODAL_PROTECTED_RESERVE_USD,
        anchor: env.MODAL_CREDIT_PERIOD_START ?? null,
        withLock: createPrismaBudgetLock(db),
      }),
      ...(approvalId === undefined ? {} : { approvalId }),
    });

    // One line per chunk attempt, so a failed source can be traced without a
    // database query. The report carries no credential: outcome, run id and a
    // redacted error only.
    const logFields = {
      outcome: report.outcome,
      polls: report.polls,
      adopted: report.adopted ?? false,
      measuredUsd: report.measuredUsd ?? null,
      chunkStatus: report.chunkStatus ?? null,
      slowSteps: report.slowSteps.length,
    };
    if (report.outcome === "completed") {
      log.info({
        event: "chunk.completed",
        chunkId,
        sourceId: report.sourceId ?? null,
        runId: report.runId,
        fields: logFields,
      });
    } else {
      log.warn({
        event: `chunk.${report.outcome}`,
        chunkId,
        sourceId: report.sourceId ?? null,
        runId: report.runId,
        fields: {
          ...logFields,
          ...(report.missing === undefined ? {} : { missing: report.missing.join(",") }),
        },
        ...(report.error === undefined ? {} : { error: report.error }),
      });
    }

    // Sequential advance: exactly one next chunk, and only after a completion.
    // A cancellation or failure is an operator-visible stop, not something to
    // skip past.
    const sourceId = report.sourceId;
    if (report.outcome === "completed" && sourceId !== undefined) {
      // Chat replay is collected *after* the media, and its failure is never
      // allowed to fail a scan that has already paid for a GPU run. The service
      // returns a typed refusal; the step reports it and moves on.
      await step.run("collect-chat", async () => {
        try {
          const { registry } = createProductionSourceRegistry();
          const chat = createChatEvidenceService({
            db,
            registry,
            objects: createS3ChatEvidenceObjects({
              client: s3Client,
              bucket: s3Bucket,
            }),
          });
          const outcome = await chat.refreshChunkChat(chunkId);
          if (outcome.ok) {
            log.info({
              event: "chunk.chat-collected",
              chunkId,
              fields: {
                messageCount: outcome.messageCount,
                buckets: outcome.buckets.length,
                stored: outcome.stored,
              },
            });
            return {
              ok: true,
              messageCount: outcome.messageCount,
              buckets: outcome.buckets.length,
              stored: outcome.stored,
            };
          }
          // Expected for an upload, a VOD without chat, or a missing Client-ID.
          log.info({
            event: "chunk.chat-unavailable",
            chunkId,
            fields: { code: outcome.code },
          });
          return { ok: false, code: outcome.code };
        } catch (error) {
          return {
            ok: false,
            code: "CHAT_UNAVAILABLE",
            message:
              error instanceof Error ? error.message : "Unknown chat error.",
          };
        }
      });

      // Drafting comes before the advance so a source cannot reach review with
      // a verified chunk that has no candidate rows. The two are separate
      // functions, so a discovery refusal never fails the scan that paid for
      // the GPU run.
      await step.run("request-drafting", () =>
        inngest.send({
          name: "candidates/draft.requested",
          data: { chunkId },
        }),
      );

      await step.run("advance-source", () =>
        advanceSource(
          {
            store: createPrismaProducerStore(db),
            emit: async ({ chunkId: nextChunkId, attempts }) => {
              await inngest.send({
                name: "scan/chunk.requested",
                data: { chunkId: nextChunkId, attempts },
              });
            },
          },
          { sourceId, completedChunkId: chunkId },
        ),
      );
    }

    return report;
  },
);
